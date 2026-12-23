import { createRequestBudget } from '../src/plugins/ai-screen-analysis/request-policy';
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createApp } from '../src/server/app';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Automation } from '../src/core/automation/workflow';
import { WorkLifecycle } from '../src/core/work-lifecycle';
import { PluginManager } from '../src/plugin-manager/manager';
import type { PluginContext } from '../src/plugin-sdk';
import { createPluginImageAnalysis } from '../src/server/plugin-image-analysis';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../src/core/meetings/controller';
import { composeServices } from '../src/server/composition';

test('shutdown closes admission synchronously, including a request still reading its body', async t => {
    const root = mkdtempSync(join(tmpdir(), 'shutdown-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller);
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    let release!: () => void;
    const pending = services.plugins.route('jira', 'issue-updates', 'demo', 'POST',
        () => new Promise(resolve => { release = () => resolve({}); }));
    const closing = services.close();
    release();
    await assert.rejects(pending, /disabled|shutting down/);
    assert.throws(() => services.transcriptions.start('demo', {}), { status: 503 });
    await assert.rejects(() => services.summaries.start('demo', {}), { status: 503 });
    await assert.rejects(services.overviews.generate('p', [], {}), { status: 503 });
    await assert.rejects(controller.startSession({ botName: 'Test', meetingUrl: 'https://zoom.us/j/12345678901' }), { status: 503 });
    assert.equal(services.close(), closing);
    await closing;
});

for (const stage of ['recording', 'upload', 'transcription', 'extract', 'merge', 'llm-timeout', 'jira', 'jira-timeout', 'webhook', 'save', 'overview', 'stuck', 'deadline']) {
    test('SIGTERM during ' + stage, { timeout: 15000 }, async t => {
        const root = mkdtempSync(join(tmpdir(), 'shutdown-'));
        let restarted: ReturnType<typeof composeServices> | undefined;
        const child = fork(join(__dirname, 'support/shutdown-server.ts'), [root, stage], { execArgv: ['--import', 'tsx'] });
        t.after(async () => {
            await restarted?.close();
            if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
            rmSync(root, { recursive: true, force: true });
        });
        let signals = 0;
        child.on('message', message => {
            if (message === 'ready') {
                signals++;
                child.kill('SIGTERM');
            }
        });
        const [code, signal] = await once(child, 'exit');
        assert.equal(signal, null);
        assert.equal(code, stage === 'stuck' || stage === 'deadline' ? 1 : 0);
        if (stage !== 'save') assert.equal(signals, 1);
        const read = (...path: string[]) => JSON.parse(readFileSync(join(root, ...path), 'utf8'));
        const events = readFileSync(join(root, 'events'), 'utf8').trim().split('\n');
        assert.equal(events.filter(e => e === 'shutdown').length, 1);
        if (stage === 'deadline') return;
        if (stage === 'recording' || stage === 'stuck') {
            assert.deepEqual(events, ['shutdown', 'stop', 'worker exit']);
            const folder = readdirSync(join(root, 'recordings')).find(f => f !== 'demo')!;
            assert.equal(read('recordings', folder, 'session.json').status, 'completed');
            return;
        }
        let retries = 0;
        const unexpected = async () => { retries++; throw Error('Unexpected request'); };
        t.mock.method(globalThis, 'fetch', unexpected);
        restarted = composeServices(new Controller(root, () => { throw Error('Unexpected worker'); }),
            { aiFetch: unexpected, deepgramFetch: unexpected, jiraFetch: unexpected });
        await restarted.ready;
        if (stage === 'overview') {
            const history = restarted.overviews.listHistory('project', 1, 10);
            assert.equal(history.total, 1);
            assert.equal(restarted.overviews.getHistory('project', history.entries[0].id).answer, 'New answer');
        } else if (stage === 'webhook') {
            const status = await restarted.plugins.route('outgoing-webhooks', 'status', 'demo') as { status: string; confirmation: string };
            assert.equal(status.status, 'unconfirmed');
            assert.ok(status.confirmation);
            await assert.rejects(restarted.plugins.route('outgoing-webhooks', 'send', 'demo', 'POST'), /duplicate/);
        } else if (stage.startsWith('jira')) {
            const status = await restarted.plugins.route('jira', 'issue-updates', 'demo') as {
                copiedFromSummary: boolean;
                sources: { stale: boolean; draft: { issues: { text: string }[] } }[];
            };
            assert.equal(status.copiedFromSummary, true);
            assert.equal(status.sources[0].stale, false);
            assert.equal(status.sources[0].draft.issues[0].text, 'Saved update');
            assert.ok(!events.includes('request'));
            if (stage === 'jira-timeout') assert.ok(!events.includes('jira write'));
        } else if (stage === 'upload' || stage === 'transcription') {
            if (stage === 'upload') assert.ok(events.includes('upload closed'));
            const state = read('recordings', 'demo', 'transcription.json');
            assert.equal(state.status, stage === 'upload' ? 'interrupted' : 'completed');
            assert.equal(restarted.transcriptions.get('demo').transcript?.text, stage === 'upload' ? 'Old transcript' : 'New transcript');
        } else {
            const completed = stage === 'merge' || stage === 'save';
            const state = read('recordings', 'demo', 'summary.json');
            assert.equal(state.status, completed ? 'completed' : 'interrupted');
            assert.equal(restarted.summaries.get('demo').result?.text, completed ? 'New summary' : 'Old summary');
            if (stage === 'extract') assert.equal(events.filter(e => e === 'request').length, 1);
            if (stage === 'merge') assert.ok(events.filter(e => e === 'request').length >= 3);
        }
        if (['upload', 'llm-timeout', 'jira-timeout', 'webhook'].includes(stage)) assert.ok(events.includes('abort'));
        assert.equal(retries, 0);
    });
}

test('shutdown blocks the next workflow step and every queued meeting', async t => {
    const root = mkdtempSync(join(tmpdir(), 'shutdown-queue-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const steps = [{ id: 'mock:first', title: 'First' }, { id: 'mock:second', title: 'Second' }];
    const calls: string[] = [];
    const workflow = new Automation(() => steps, async (step, id) => {
        calls.push(id + '/' + step.id);
        await pending;
        return [];
    }, id => {
        const path = join(root, id);
        mkdirSync(path, { recursive: true });
        return path;
    });
    const config = { enabled: true, steps: steps.map(({ id }) => ({ id })) };
    const first = workflow.run('first', config);
    const queued = workflow.run('queued', config);
    const idle = workflow.drain();
    finish();
    await Promise.all([idle, first, queued, workflow.run('late', config)]);
    assert.deepEqual(calls, ['first/mock:first']);
    assert.equal(workflow.status('first')?.status, 'interrupted');
    assert.deepEqual(workflow.status('first')?.completed, ['mock:first']);
    assert.equal(workflow.status('queued')?.status, 'interrupted');
    assert.equal(workflow.status('late'), undefined);
});

test('a provider timeout during shutdown cannot start another paid image request', async t => {
    const root = mkdtempSync(join(tmpdir(), 'shutdown-vision-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const stop = new AbortController();
    let calls = 0;
    const services = composeServices(new Controller(root, () => { throw Error('Unexpected worker'); }), {
        aiFetch: async () => {
            calls++;
            stop.abort();
            return new Response(null, { status: 504 });
        },
    });
    t.after(() => services.close());
    services.compatibleModels.save(undefined, { name: 'Test', baseUrl: 'https://ai.invalid', model: 'test' });
    const analysis = createPluginImageAnalysis(services.ai, services.llm, stop.signal);
    const model = analysis.models()[0];
    const prepared = analysis.prepare(model.id, model.selection)!;
    const signal = new AbortController().signal;
    const budget = createRequestBudget({
        maxAttempts: 8, maxRetriesPerImage: 2, retryPolicy: 'timeouts', selectedFrames: 1, maximumRequests: 3,
    }, () => {});
    await assert.rejects(budget.request(beforeRequest =>
        prepared.analyze({ bytes: Buffer.from('mock'), mime: 'image/jpeg' }, 'test', signal, beforeRequest),
        text => text, signal));
    assert.equal(budget.statistics.attempts, 1);
    assert.equal(budget.statistics.unknown, 1);
    assert.equal(calls, 1);
});

test('shutdown during plugin validation prevents starting activation', async t => {
    const root = mkdtempSync(join(tmpdir(), 'shutdown-plugin-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const work = new WorkLifecycle();
    let activations = 0;
    const manager = new PluginManager(root, [{
        manifest: { id: 'fixture', name: 'Fixture', description: 'Test', version: '1', pluginApiVersion: 1,
            enabledByDefault: false, capabilities: [], uiContributions: [] },
        validateConfiguration: async () => { void work.drain(); },
        activate: () => { activations++; },
    }], () => ({} as PluginContext), 1000, undefined, work);
    await manager.setEnabled('fixture', true);
    await manager.close();
    assert.equal(activations, 0);
});

test('HTTP rejects a partially received settings PUT after stopping starts', async t => {
    const root = mkdtempSync(join(tmpdir(), 'shutdown-http-'));
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller);
    const server = createApp(controller, { publicDir: 'public', services });
    t.after(async () => {
        server.close();
        server.closeAllConnections();
        await services.close();
        rmSync(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const received = once(server, 'request');
    const client = request({ hostname: '127.0.0.1', port: address.port, path: '/api/settings/deepgram',
        method: 'PUT', headers: { 'Content-Type': 'application/json' } });
    const response = once(client, 'response');
    client.write('{"apiKey":');
    const [incoming] = await received;
    await once(incoming, 'data');
    const closing = services.close();
    client.end('"fixture"}');
    const [reply] = await response;
    reply.resume();
    assert.equal(reply.statusCode, 503);
    assert.equal(services.deepgram.metadata().configured, false);
    await closing;
});
