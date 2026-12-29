import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller, type Worker } from '../../src/core/meetings/controller';
import { composeServices } from '../../src/server/composition';
import type { SummarySchedule } from '../../src/core/summary/instructions';
import type { AutomationConfig } from '../../src/core/automation/workflow';

function temporary(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'history-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

async function setup(t: TestContext, hold?: Promise<void>) {
    const root = temporary(t);
    const worker = Object.assign(new EventEmitter(), { send() {}, kill() {} }) satisfies Worker;
    const controller = new Controller(root, () => worker);
    const rule: SummarySchedule & { automation: AutomationConfig } = {
        id: 'daily', name: 'Daily', summaryPrompt: 'Original instructions',
        automation: { enabled: true, steps: [{ id: 'core:deepgram' }, { id: 'core:summary' }] },
    };
    const calls: string[] = [];
    const sttRequests: URLSearchParams[] = [];
    const services = composeServices(controller, {
        schedules: () => [rule],
        deepgramFetch: async url => {
            calls.push('stt');
            sttRequests.push(new URL(String(url)).searchParams);
            await hold;
            return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'Demo.' }] }] } });
        },
        aiFetch: async (url, options) => {
            const body = JSON.parse(String(options?.body));
            calls.push([new URL(String(url)).host, body.model, body.messages[0].content].join(' '));
            return Response.json({ choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }] });
        },
    });
    t.after(() => services.close());
    await services.ready;
    services.deepgram.save('fixture-stt-secret');
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    async function record(beforeRecording?: (dir: string) => void) {
        const { id } = await controller.startSession({ botName: 'Bot', meetingUrl: 'https://zoom.us/j/12345678901' }, rule.id,
            { scheduled: true, summaryModel: rule.summaryModel });
        const dir = controller.getSessionDirectory(id);
        beforeRecording?.(dir);
        worker.emit('message', { type: 'status', status: 'recording' });
        writeFileSync(join(dir, 'audio.webm'), 'audio');
        return { id, dir, finish() {
            worker.emit('message', { type: 'done', files: [
                { id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready', bytes: 5 },
            ] });
            worker.emit('exit', 0);
        } };
    }
    return { ...services, root, controller, rule, calls, record, sttRequests };
}

async function restart(t: TestContext, root: string, id: string) {
    const copy = temporary(t);
    cpSync(join(root, 'recordings'), join(copy, 'recordings'), { recursive: true });
    const controller = new Controller(copy, () => { throw Error('unexpected worker'); });
    const calls: string[] = [];
    const services = composeServices(controller, {
        schedules: () => [{ id: 'daily', name: 'Edited', summaryPrompt: '', automation: { enabled: true, steps: [{ id: 'core:deepgram' }] } }],
        deepgramFetch: async () => { calls.push('replay'); throw Error(); },
    });
    t.after(() => services.close());
    await services.ready;
    const start = t.mock.method(services.transcriptions, 'startAutomated');
    await controller.events.dispatch({ type: 'meeting.completed', meetingId: id, occurredAt: new Date().toISOString() });
    await delay(5);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(calls, []);
    return services.automation.status(id);
}

test('a completed manifest without a dispatched job retains the launch plan and never replays', async t => {
    const f = await setup(t);
    const { id, dir, finish } = await f.record();
    assert.equal(f.automation.status(id)?.status, 'planned');
    f.automation.drain();
    finish();
    assert.equal(JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8')).status, 'completed');
    const saved = await restart(t, f.root, id);
    assert.equal(saved?.status, 'not_started');
    assert.deepEqual(saved.steps?.map(step => step.status), ['not_started', 'not_started']);
    assert.deepEqual(saved.plannedSteps, ['core:deepgram', 'core:summary']);
    assert.deepEqual(f.calls, []);
});

test('the same scheduled workflow uses the Deepgram preferences current at execution', async t => {
    const f = await setup(t);
    for (const [language, diarize] of [['en', true], ['ru', false], ['multi', true]] as const) {
        const { id, dir, finish } = await f.record();
        const planned = JSON.parse(readFileSync(join(dir, 'automation.json'), 'utf8'));
        assert.equal(planned.steps[0].language, undefined);
        f.deepgram.update({ language, diarize });
        finish();
        for (let n = 0; n < 200 && f.automation.isRunning(id); n++) await delay(10);
        const run = f.automation.status(id);
        assert.equal(run?.status, 'completed', run?.error);
        assert.equal(run.steps?.[0].language, language);
        assert.equal(run.steps?.[0].diarize, diarize);
        const request = f.sttRequests.at(-1)!;
        assert.equal(request.get('language'), language);
        assert.equal(request.get('diarize_model'), diarize ? 'latest' : null);
        const { transcript } = f.transcriptions.get(id);
        assert.equal(transcript?.language, language);
        assert.equal(transcript?.diarize, diarize);
    }
    assert.equal(f.sttRequests.length, 3);
});

test('schedule edits and a new default provider do not change a planned summary', async t => {
    const f = await setup(t);
    const { id, dir, finish } = await f.record();
    const planned = f.automation.status(id)!;
    f.rule.summaryPrompt = 'Replacement';
    f.rule.automation.steps.pop();
    f.ai.save({ provider: 'zai', model: 'glm-4.7', apiKey: 'other-secret' });
    finish();
    for (let n = 0; n < 200 && f.automation.isRunning(id); n++) await delay(10);
    const saved = f.automation.status(id)!;
    assert.equal(saved.status, 'completed', saved.error);
    assert.equal(saved.scheduleRevision, planned.scheduleRevision);
    assert.equal(saved.steps?.[1].provider, 'openai');
    assert.equal(saved.steps?.[0].model, 'nova-3');
    assert.ok(saved.steps?.every(step => step.startedAt && step.endedAt && step.status === 'completed'));
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1], /api.openai.com gpt-4.1 .*Original instructions/s);
    assert.doesNotMatch(readFileSync(join(dir, 'automation.json'), 'utf8'), /secret|Original instructions|Replacement|https:/);
    assert.deepEqual(await restart(t, f.root, id), saved);
});

test('the summary step runs the recorded custom model once despite subsequent schedule edits', async t => {
    const f = await setup(t);
    f.ai.save({ provider: 'zai', model: 'glm-4.7', apiKey: 'other-secret', activate: false });
    const summaryModel = { provider: 'zai', model: 'glm-5.4', effort: 'high' };
    f.rule.summaryModel = summaryModel;
    const { id, finish } = await f.record();
    f.rule.summaryModel = null;
    finish();
    for (let n = 0; n < 200 && f.automation.isRunning(id); n++) await delay(10);
    assert.equal(f.automation.status(id)?.status, 'completed');
    assert.deepEqual(f.controller.getSession(id)?.summaryModel, summaryModel);
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1], /api.z.ai glm-5.4/);
    assert.equal(f.summaries.get(id).result?.effort, 'high');
});

test('a missing scheduled profile leaves the recording usable without falling back to global AI', async t => {
    const f = await setup(t);
    f.rule.summaryModel = { provider: 'deleted' };
    const { id, finish } = await f.record();
    finish();
    for (let n = 0; n < 200 && f.automation.isRunning(id); n++) await delay(10);
    assert.equal(f.controller.getSession(id)?.status, 'completed');
    assert.equal(f.automation.status(id)?.status, 'failed');
    assert.deepEqual(f.calls, ['stt']);
    assert.match((await f.summaries.form(id)).formError!, /unavailable/);
    assert.equal((await f.summaries.form(id, { provider: 'openai', model: 'gpt-4.1' })).destination?.model, 'gpt-4.1');
});

for (const change of ['remove', 'redirect', 'change key']) {
    test('planned compatible profile cannot silently ' + change, async t => {
        const f = await setup(t);
        const fields = { name: 'Demo', model: 'demo', baseUrl: 'https://original.test/v1', apiKey: 'fixture-key' };
        const profile = f.compatibleModels.save(undefined, fields);
        f.rule.summaryModel = { provider: profile.id };
        const { id, finish } = await f.record();
        finish();
        if (change === 'remove') f.compatibleModels.remove(profile.id);
        else f.compatibleModels.save(profile.id, { ...fields, ...(change === 'redirect'
            ? { baseUrl: 'https://other.test/v1' } : { apiKey: 'replacement-key' }) });
        for (let n = 0; n < 200 && f.automation.isRunning(id); n++) await delay(10);
        const saved = f.automation.status(id)!;
        assert.equal(saved.status, 'failed');
        assert.match(saved.error!, /changed/);
        assert.equal(saved.steps?.[1].provider, profile.id);
        assert.ok(f.controller.getSession(id)?.summaryModel?.profileVersion);
        if (change === 'redirect') assert.match((await f.summaries.form(id)).formError!, /server changed/);
        assert.deepEqual(f.calls, ['stt']);
    });
}

test('restart during a paid step marks just that step interrupted and preserves untouched steps', async t => {
    const hold = Promise.withResolvers<void>();
    const f = await setup(t, hold.promise);
    t.after(() => hold.resolve());
    const { id, finish } = await f.record();
    finish();
    await delay(5);
    assert.equal(f.automation.status(id)?.status, 'running');
    const saved = await restart(t, f.root, id);
    assert.equal(saved?.status, 'interrupted');
    assert.deepEqual(saved.steps?.map(step => step.status), ['interrupted', 'not_started']);
    assert.ok(saved.steps?.[0].startedAt);
    assert.equal(saved.steps?.[1].startedAt, undefined);
    hold.resolve();
});

test('an unwritable intent blocks all work while the recording can still complete', async t => {
    const f = await setup(t);
    const { id, finish } = await f.record(dir => mkdirSync(join(dir, 'automation.json')));
    finish();
    assert.equal(f.controller.getSession(id)?.status, 'completed');
    assert.equal(f.automation.status(id)?.status, 'not_started');
    assert.deepEqual(f.calls, []);
});

test('waiting for another job never counts as a started step across restart', async t => {
    const f = await setup(t);
    const busy = t.mock.method(f.transcriptions, 'isBusy', () => true);
    const { id, finish } = await f.record();
    finish();
    await delay(5);
    assert.equal(f.automation.status(id)?.status, 'queued');
    const saved = await restart(t, f.root, id);
    assert.equal(saved?.status, 'not_started');
    assert.ok(saved.steps?.every(step => step.status === 'not_started' && !step.startedAt));
    f.automation.close();
    busy.mock.restore();
    await f.automation.drain();
    assert.deepEqual(f.calls, []);
});

test('a replaced webhook connection stops the scheduled step before plugin dispatch', async t => {
    const f = await setup(t);
    const { webhookConnection } = await import('../../src/infrastructure/settings/outgoing-webhooks');
    const connection = webhookConnection(f.root);
    const config = { url: 'https://receiver.test/private', token: 'fixture-secret',
        mapping: [{ field: 'summary' as const, key: 'summary' }] };
    connection.save(config);
    await f.plugins.setEnabled('outgoing-webhooks', true);
    f.rule.automation.steps = [{ id: 'outgoing-webhooks:send' }];
    const { id, finish, dir } = await f.record();
    connection.save({ ...config, url: 'https://other.test/private' });
    finish();
    for (let n = 0; n < 200 && f.automation.isRunning(id); n++) await delay(10);
    const saved = f.automation.status(id)!;
    assert.equal(saved.status, 'failed');
    assert.match(saved.error!, /changed/);
    assert.doesNotMatch(readFileSync(join(dir, 'automation.json'), 'utf8'), /private|fixture-secret|receiver|other.test/);
});

test('failed completed manifest publication never authorizes the durable plan', async t => {
    const f = await setup(t);
    const { id, finish, dir } = await f.record();
    const fs = (await import('node:fs')).default;
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
        if (to === join(dir, 'session.json')) throw Object.assign(Error(), { code: 'ENOSPC' });
        rename(from, to);
    });
    try { finish(); } finally { fault.mock.restore(); }
    assert.equal(JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8')).status, 'recording');
    assert.equal((await restart(t, f.root, id))?.status, 'not_started');
    assert.deepEqual(f.calls, []);
});
