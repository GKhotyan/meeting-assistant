import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, type Worker } from '../src/core/meetings/controller';
import { openReadyFile } from '../src/core/recording/access';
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

test('F06 late connection progress preserves capture, history and one durable automation start', async t => {
    const worker = new TestWorker(), next = new TestWorker();
    let launches = 0;
    const { controller, events } = setup(t, () => launches++ ? next : worker);
    const startedAt = '2026-12-18T10:00:00Z';
    const nextRetryAt = '2026-12-18T10:00:05Z';
    const first = { number: 1, startedAt, endedAt: startedAt, outcome: 'failed', error: 'Connection lost' };
    const second = { number: 2, startedAt: nextRetryAt, outcome: 'connecting' };
    let plans = 0, starts = 0;
    const saved = () => JSON.parse(fs.readFileSync(join(controller.getSessionDirectory(id), 'session.json'), 'utf8'));
    controller.prepareAutomation = () => ({
        persist() {
            plans++;
            return () => {
                assert.equal(saved().status, 'completed');
                starts++;
            };
        },
    });
    const { id } = await controller.startSession(input, 'daily');
    const status = (value: string) => worker.message({ type: 'status', status: value, detail: 'Connection update' });
    status('waiting');
    assert.equal(saved().status, 'waiting');
    worker.message({ type: 'attempts', attempts: [first], nextRetryAt });
    assert.equal(saved().status, 'retrying');
    assert.equal(saved().nextRetryAt, nextRetryAt);
    worker.message({ type: 'attempts', attempts: [first, second] });
    assert.equal(saved().status, 'joining');
    worker.message(recording);
    assert.equal(saved().status, 'recording');

    for (const late of ['waiting', 'connecting', 'joining']) {
        status(late);
        assert.equal(controller.getSession(id)?.status, 'recording');
        assert.equal(saved().status, 'recording');
        assert.equal(saved().error, undefined);
    }
    worker.message({ type: 'attempts', attempts: [first, second], nextRetryAt });
    assert.equal(saved().status, 'recording');
    assert.equal(saved().nextRetryAt, undefined);
    const connected = { ...second, outcome: 'connected', endedAt: nextRetryAt };
    worker.message({ type: 'attempts', attempts: [first, connected] });
    assert.deepEqual(saved().attempts, [first, connected]);
    worker.message(recording);
    assert.equal(plans, 1);
    assert.equal(starts, 0);

    const stopping = controller.stopSession(id);
    status('waiting');
    worker.message(recording);
    assert.equal(saved().status, 'stopping');
    assert.equal(saved().error, undefined);
    const files = [{ id: 'audio', kind: 'audio', status: 'ready', name: 'audio.webm', bytes: 42 }];
    worker.message({ ...done, files });
    const completed = saved();
    worker.message({ ...done, error: 'late error' });
    worker.message(done);
    assert.deepEqual(saved(), completed);
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.files, files);
    assert.deepEqual(completed.attempts, [first, connected]);
    assert.deepEqual(worker.commands, ['start', 'stop']);
    assert.equal(starts, 1);
    assert.deepEqual(events, ['meeting.created', 'meeting.started', 'meeting.completed']);
    await assert.rejects(controller.startSession(input), { status: 409 });

    worker.emit('close');
    await stopping;
    assert.equal(controller.recordingInUse(id), false);
    await controller.startSession(input);
    worker.emit('close');
    next.emit('close');
    assert.deepEqual(saved(), completed);
    assert.equal(starts, 1);
});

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

test('D01/D15 failed startup recovery keeps readable files, freezes changes and recovers on next restart', async t => {
    const { root, controller, worker } = setup(t);
    const { id } = await controller.startSession(input);
    worker.message(recording);
    const dir = controller.getSessionDirectory(id);
    const path = join(dir, 'session.json');
    const fault = failSave(t);
    const stopping = controller.stopSession(id);
    worker.message(done);
    worker.emit('exit');
    await stopping;
    const source = JSON.parse(fs.readFileSync(path, 'utf8'));
    source.files = [{ id: 'audio', kind: 'audio', status: 'ready', name: 'audio.webm' }];
    const original = JSON.stringify(source);
    fs.writeFileSync(path, original);
    fs.writeFileSync(join(dir, 'audio.webm'), 'audio');
    const transcript = { text: 'Previous', segments: [], language: 'en', diarize: false, model: 'nova-3',
        audioFile: 'audio.webm', createdAt: source.createdAt };
    const previous = JSON.stringify({ status: 'processing', transcript });
    fs.writeFileSync(join(dir, 'transcription.json'), previous);
    const result = { text: 'Saved', provider: 'mock', model: 'mock', prompt: '', createdAt: source.createdAt, transcriptHash: 'abc' };
    const summary = JSON.stringify({ status: 'processing', result });
    fs.writeFileSync(join(dir, 'summary.json'), summary);
    const journal = join(dir, 'media-cleanup.pending.json');
    fs.writeFileSync(journal, '[]');
    const boot = () => new Controller(root, () => assert.fail());
    const blocked = boot();
    assert.equal(blocked.list()[0]?.status, 'interrupted');
    assert.match(blocked.getSession(id)!.error!, /recovery.*read.only/i);
    assert.equal(blocked.getSession(id)?.interruptionDetectedAt, undefined);
    fault.mock.restore();
    const services = composeServices(blocked);
    try {
        await services.ready;
        assert.match((await services.sessionCards.list())[0].recoveryWarning!, /restart/i);
        const { fd } = openReadyFile(blocked, id, 'audio');
        try { assert.equal(fs.readFileSync(fd, 'utf8'), 'audio'); }
        finally { fs.closeSync(fd); }
        await assert.rejects(services.automation.run(id, { enabled: true, steps: [{ id: 'core:deepgram' }] }), /recovery/i);
        await assert.rejects(services.overviews.generate('project', [blocked.getSession(id)!], {
            start: '2000-01-01T00:00:00Z', end: '2100-01-01T00:00:00Z', question: 'What changed?',
        }), /recovery/i);
        assert.equal((await services.cleanup.preview({ days: 1, types: ['audio'], protectAudio: false }, Date.parse('2100-01-01'))).files, 0);
        assert.deepEqual(services.transcriptions.get(id).transcript, transcript);
        assert.equal(services.summaries.get(id).result?.text, 'Saved');
        assert.equal(fs.readFileSync(join(dir, 'transcription.json'), 'utf8'), previous);
        assert.equal(fs.readFileSync(join(dir, 'summary.json'), 'utf8'), summary);
        assert.throws(() => services.transcriptions.start(id, {}), { status: 409 });
        await assert.rejects(() => services.summaries.start(id, {}), { status: 409 });
        assert.throws(() => blocked.setProject(id, null), { status: 409 });
        blocked.associateSchedule(id, 'legacy', 'legacy-summary');
        await services.plugins.setEnabled('outgoing-webhooks', true);
        await assert.rejects(services.plugins.route('outgoing-webhooks', 'send', id, 'POST', async () => ({})), /recovery/i);
        await assert.rejects(services.deleteMeeting(id), { status: 409 });
        assert.throws(() => blocked.prepareMediaCleanup(id, ['audio']), { status: 409 });
        assert.equal(fs.readFileSync(path, 'utf8'), original);
        assert.ok(fs.existsSync(journal));
    } finally { await services.close(); }
    const restored = boot();
    assert.ok(restored.getSession(id)?.interruptionDetectedAt);
    assert.doesNotMatch(restored.getSession(id)!.error!, /read.only/i);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(JSON.parse(fs.readFileSync(path, 'utf8')).status, 'interrupted');
    restored.setProject(id, null);
});
