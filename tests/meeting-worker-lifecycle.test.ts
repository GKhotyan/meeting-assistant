import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, type Worker } from '../src/core/meetings/controller';
import { composeServices } from '../src/server/composition';

const input = { botName: 'Notes', meetingUrl: 'https://zoom.us/j/12345678901' };
const recording = { type: 'status', status: 'recording' };
const done = { type: 'done', files: [] };

class TestWorker extends EventEmitter implements Worker {
    commands: string[] = [];
    signals: NodeJS.Signals[] = [];
    send(message: { type: string }) { this.commands.push(message.type); }
    kill(signal: NodeJS.Signals) { this.signals.push(signal); }
    message(value: unknown) { this.emit('message', value); }
}

function setup(t: TestContext, spawn?: (dir: string) => Worker) {
    const root = fs.mkdtempSync(join(tmpdir(), 'meeting-lifecycle-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const worker = new TestWorker();
    const controller = new Controller(root, spawn ?? (() => worker));
    const events: string[] = [];
    controller.events.subscribe({ async dispatch(event) { events.push(event.type); } });
    return { controller, worker, events, root };
}

// Fail only the atomic replacement. The last readable snapshot must survive.
function failSave(t: TestContext) {
    const rename = fs.renameSync;
    return t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).endsWith('/session.json'))
            throw Object.assign(Error('private storage path'), { code: 'ENOSPC' });
        rename(from, to);
    });
}

test('first save failure leaves no indexed session, worker or creation event', async t => {
    const { controller, worker, events, root } = setup(t);
    const fault = failSave(t);
    await assert.rejects(controller.startSession(input));
    assert.deepEqual(controller.list(), []);
    assert.deepEqual(events, []);
    assert.deepEqual(worker.commands, []);
    assert.deepEqual(fs.readdirSync(join(root, 'recordings')), []);
    fault.mock.restore();
    await controller.startSession(input);
    worker.emit('exit');
});

test('stop arms a single watchdog and sends IPC despite failed writes, then waits for close', async t => {
    const { controller, worker, events } = setup(t);
    const { id } = await controller.startSession(input);
    worker.message(recording);
    const path = join(controller.getSessionDirectory(id), 'session.json');
    const before = fs.readFileSync(path);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    failSave(t);
    const stopping = Promise.all([controller.stopSession(id), controller.stopSession(id)]);
    const status = stopping.then(() => 'closed', () => 'rejected');
    assert.deepEqual(worker.commands, ['start', 'stop']);
    assert.match(controller.getSession(id)!.error!, /save/i);
    assert.doesNotMatch(controller.getSession(id)!.error!, /private/);
    t.mock.timers.tick(54999);
    assert.deepEqual(worker.signals, []);
    t.mock.timers.tick(1);
    assert.deepEqual(worker.signals, ['SIGKILL']);
    await assert.rejects(controller.startSession(input), { status: 409 });
    worker.emit('close');
    assert.equal(await status, 'closed');
    assert.equal(controller.getSession(id)?.status, 'interrupted');
    assert.deepEqual(events, ['meeting.created', 'meeting.started']);
    assert.deepEqual(fs.readFileSync(path), before);
});

test('IPC write failures remain local and never publish an unsaved completion', async t => {
    const { controller, worker, events } = setup(t);
    const { id } = await controller.startSession(input);
    const fault = failSave(t);
    worker.message(recording);
    assert.deepEqual(events, ['meeting.created']);
    fault.mock.restore();
    worker.message(recording);
    assert.equal(controller.getSession(id)?.error, undefined);
    failSave(t);
    worker.message(done);
    worker.emit('exit');
    worker.emit('close');
    assert.deepEqual(events, ['meeting.created', 'meeting.started']);
    assert.match(controller.getSession(id)!.error!, /save/i);
});

test('a real asynchronous fork failure without exit releases the slot on close', { timeout: 5000 }, async t => {
    let child!: ReturnType<typeof fork>;
    let exited = false;
    const codes: string[] = [];
    const next = new TestWorker();
    let closed!: () => void;
    const close = new Promise<void>(resolve => { closed = resolve; });
    const { controller } = setup(t, dir => {
        if (child) return next;
        child = fork('unused', [], { execPath: join(dir, 'missing-executable'), stdio: 'ignore' });
        child.on('error', (error: NodeJS.ErrnoException) => codes.push(error.code!));
        child.on('exit', () => { exited = true; });
        child.on('close', closed);
        return child;
    });
    const { id } = await controller.startSession(input);
    await close;
    assert.ok(codes.includes('ENOENT'));
    assert.equal(exited, false);
    assert.equal(controller.getSession(id)?.status, 'failed');
    await controller.startSession(input);
    next.emit('exit');
});

test('worker error keeps the slot until close and settles all shutdown waiters once', async t => {
    const { controller, worker } = setup(t);
    const { id } = await controller.startSession(input);
    const stopping = controller.stopSession(id);
    worker.emit('error', Error('channel'));
    worker.emit('error', Error('second error'));
    worker.message(done);
    const shutdown = controller.shutdown();
    assert.equal(controller.getSession(id)?.status, 'failed');
    assert.deepEqual(worker.signals, ['SIGTERM']);
    await assert.rejects(controller.startSession(input), { status: 409 });
    worker.emit('close');
    await Promise.all([stopping, shutdown]);
    await controller.startSession(input);
    worker.emit('exit');
});

for (const first of ['done', 'exit', 'close']) {
    test(first + ' freezes the result against repeated stop, late IPC and errors', async t => {
        const firstWorker = new TestWorker(), next = new TestWorker();
        let launches = 0;
        const { controller, events } = setup(t, () => launches++ ? next : firstWorker);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const { id } = await controller.startSession(input);
        firstWorker.message(recording);
        if (first === 'done') firstWorker.message(done);
        else firstWorker.emit(first);
        const snapshot = controller.getSession(id);
        assert.equal(snapshot?.status, first === 'done' ? 'completed' : 'interrupted');
        const stopping = [controller.stopSession(id), controller.stopSession(id)];
        assert.deepEqual(controller.getSession(id), snapshot);
        assert.deepEqual(firstWorker.commands, ['start']);
        if (first === 'done') {
            await assert.rejects(controller.startSession(input), { status: 409 });
            firstWorker.emit('exit');
        }
        await Promise.all(stopping);
        await controller.startSession(input);
        firstWorker.message(recording);
        firstWorker.message({ ...done, error: 'late error' });
        firstWorker.emit('error', Error('late channel failure'));
        firstWorker.emit('close');
        firstWorker.emit('exit');
        t.mock.timers.tick(55000);
        assert.deepEqual(firstWorker.signals, []);
        assert.deepEqual(controller.getSession(id), snapshot);
        assert.deepEqual(events, ['meeting.created', 'meeting.started',
            ...(first === 'done' ? ['meeting.completed'] : []), 'meeting.created']);
        await assert.rejects(controller.startSession(input), { status: 409 });
        next.emit('exit');
    });
}

test('cancellation while waiting never schedules provider or plugin work', async t => {
    const { controller, worker, events } = setup(t);
    const services = composeServices(controller, {
        schedules: () => [{ id: 'daily', name: 'Daily', summaryPrompt: '', automation: { enabled: true, steps: [
            { id: 'core:deepgram' }, { id: 'core:summary' }, { id: 'outgoing-webhooks:send' },
        ] } }],
        deepgramFetch: async () => { throw Error('unexpected STT'); },
        aiFetch: async () => { throw Error('unexpected LLM'); },
    });
    t.after(() => services.close());
    await services.ready;
    const starts = [t.mock.method(services.transcriptions, 'start'), t.mock.method(services.summaries, 'start'),
        t.mock.method(services.plugins, 'runAutomationStep')];
    const { id } = await controller.startSession(input, 'daily');
    worker.message({ type: 'status', status: 'waiting' });
    const stopping = controller.stopSession(id);
    worker.message({ type: 'status', status: 'stopping' });
    worker.message(done);
    worker.message(recording);
    worker.message(done);
    worker.emit('exit');
    await stopping;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['meeting.created']);
    assert.equal(services.automation.status(id), undefined);
    assert.deepEqual(starts.map(start => start.mock.callCount()), [0, 0, 0]);
    const saved = JSON.parse(fs.readFileSync(join(controller.getSessionDirectory(id), 'session.json'), 'utf8'));
    assert.equal(saved.status, 'interrupted');
    assert.match(saved.error, /before recording/i);
    assert.ok(saved.endedAt);
});

test('stop before capture cannot be turned into success by late recording or partial setup files', async t => {
    const { controller, worker, events } = setup(t);
    const { id } = await controller.startSession(input);
    const stopping = controller.stopSession(id);
    worker.message(recording);
    worker.message({ type: 'done', files: [{ id: 'audio', kind: 'audio', status: 'ready', name: 'audio.webm', bytes: 42 }] });
    worker.emit('exit');
    await stopping;
    assert.equal(controller.getSession(id)?.status, 'interrupted');
    assert.equal(controller.getSession(id)?.files.length, 1);
    assert.deepEqual(events, ['meeting.created']);
});

test('confirmed recording can stop synchronously and publish exactly one durable completion', async t => {
    const { controller, worker, events } = setup(t);
    const { id } = await controller.startSession(input);
    const path = join(controller.getSessionDirectory(id), 'session.json');
    const observed: string[] = [];
    controller.events.subscribe({ async dispatch() {
        observed.push(JSON.parse(fs.readFileSync(path, 'utf8')).status);
    } });
    worker.message(recording);
    await new Promise(resolve => setImmediate(resolve));
    worker.send = () => {
        worker.message(done);
        worker.message(done);
        worker.emit('exit');
    };
    await controller.stopSession(id);
    assert.deepEqual(events, ['meeting.created', 'meeting.started', 'meeting.completed']);
    assert.deepEqual(observed, ['recording', 'completed']);
    assert.equal(controller.getSession(id)?.status, 'completed');
});

test('a stalled worker after done cannot block forever or release its slot on a channel error', async t => {
    const { controller, worker, events } = setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { id } = await controller.startSession(input);
    worker.message(recording);
    worker.message(done);
    worker.emit('error', Error('late channel failure'));
    t.mock.timers.tick(55000);
    assert.deepEqual(worker.signals, ['SIGKILL']);
    await assert.rejects(controller.startSession(input), { status: 409 });
    worker.emit('close');
    assert.equal(controller.getSession(id)?.status, 'completed');
    assert.deepEqual(events, ['meeting.created', 'meeting.started', 'meeting.completed']);
});

test('synchronous start IPC failure stops the live worker and waits for exit', async t => {
    const first = new TestWorker(), next = new TestWorker();
    first.send = () => { throw Error('channel unavailable'); };
    let launches = 0;
    const { controller } = setup(t, () => launches++ ? next : first);
    await assert.rejects(controller.startSession(input), /channel unavailable/);
    assert.equal(controller.list()[0].status, 'failed');
    assert.deepEqual(first.signals, ['SIGTERM']);
    await assert.rejects(controller.startSession(input), { status: 409 });
    first.emit('exit');
    await controller.startSession(input);
    next.emit('close');
});

test('a failed worker factory leaves a durable failed session and no live slot', async t => {
    const next = new TestWorker();
    let launches = 0;
    const { controller } = setup(t, () => {
        if (!launches++) throw Error('spawn failed');
        return next;
    });
    await assert.rejects(controller.startSession(input), /spawn failed/);
    const failed = controller.list()[0];
    assert.equal(failed.status, 'failed');
    assert.ok(failed.endedAt);
    const path = join(controller.getSessionDirectory(failed.id), 'session.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')), failed);
    await controller.startSession(input);
    next.emit('exit');
});
