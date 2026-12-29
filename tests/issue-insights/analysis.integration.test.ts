import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { archive, provision, task } from './application';
import { ok, signal, sqliteTest, temp } from './fixture';
import { issue } from '../plugins/jira-analytics-fixtures';
import type { MeetingKey } from '../../src/infrastructure/storage/issue-insights/contracts';

const observation = { issue: 'i1', kind: 'dependency', text: 'Needs access', certainty: 'reported', match: 'explicit', segments: [0] };
const answer = (observations = [observation]) => JSON.stringify({ observations });
const credentials = { provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-secret-key' };
function update(path: string, change: (data: any) => void) {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    change(data);
    writeFileSync(path, JSON.stringify(data));
}

async function setup(t: TestContext, issueInsightsModel?: object) {
    const root = temp(t);
    const files = archive(root);
    const { project, mids: [mid], dirs, jira } = files;
    if (issueInsightsModel) update(join(dirs[0], 'session.json'), data => {
        data.issueInsightsModel = issueInsightsModel;
        data.summaryModel = { provider: 'openai', model: 'gpt-5', effort: 'high' };
    });
    jira.rows.push({ ...issue(2), key: 'PIM-2' });
    const calls: any[] = [];
    const mock = {
        usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72,
            prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 7 } } as object | undefined,
        reply: async () => answer(),
    };
    const app = files.start({}, async (_, init) => {
        calls.push(JSON.parse(String(init?.body)));
        const content = await mock.reply();
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }], usage: mock.usage });
    });
    const { services, plugins, api } = app;
    t.after(() => services.close());
    await services.ready;
    await plugins.setEnabled('jira', true);
    const access = await provision(app, project);
    services.ai.save(credentials);
    const key = { mid, access, signal };
    const path = join(dirs[0], 'transcription.json');
    const change = (text: string) => update(path, x => { x.transcript.text = text; x.transcript.segments = []; });
    const command = async (force = false, p: MeetingKey = key) => ({
        ...p, force, formVersion: (await ok(api.previewAnalysis({ ...p, force }))).formVersion,
    });
    return { ...app, ...files, root, key, change, calls, mock, command };
}

sqliteTest('one reviewed request for two issues, local evidence, accounting, reuse, explicit force and edits', async t => {
    const { api, key, calls, mock, command, services, jira } = await setup(t);
    const jiraCount = jira.calls.length;
    const preview = await ok(api.previewAnalysis(key));
    assert.equal(preview.candidates, 2);
    assert.equal(preview.previous.latest, null);
    assert.equal(preview.destination.model, credentials.model);
    assert.doesNotMatch(JSON.stringify(preview), /secret|needs access/i);
    assert.equal(calls.length, 0);
    mock.reply = async () => {
        assert.equal((await ok(api.getProcessingState(key))).latest?.status, 'running');
        return answer([observation, { ...observation, kind: 'action_item', text: 'Request access' },
            { ...observation, kind: 'progress', text: 'Ready', issue: 'i2' }]);
    };
    const published = await ok(api.startAnalysis(await command()));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].response_format, { type: 'json_object' });
    assert.equal(calls[0].messages.length, 2);
    assert.doesNotMatch(JSON.stringify(calls), /fixture-secret|transcriptVer|issueId|createdAt/);
    const data = await ok(api.getMeetingResult(key));
    assert.equal(data.fresh.state, 'current');
    assert.equal(data.original?.observations.length, 3);
    const fact = data.effective!.observations[0];
    assert.equal(fact.evidence[0].startMs, 100);
    assert.equal((await ok(api.getIssueHistory({ access: key.access, signal, issueId: task }))).items.length, 2);
    assert.equal((await ok(api.startAnalysis(await command()))).action, 'reuse');
    const { kind, certainty, state, category, episodeId, eventMs, eventBasis } = fact;
    await ok(api.saveManualCorrection({ ...key, cid: randomUUID(), baseRun: published.saved.run, anchor: fact.anchor,
        expectedEdit: data.editRev, expectedRev: data.rev, patch: { target: 'fact', value: {
            kind, certainty, state, category, episodeId, eventMs, eventBasis, body: 'Corrected',
        } } }));
    const force = await command(true);
    assert.equal((await api.startAnalysis({ ...force, force: false })).ok, false);
    assert.equal((await ok(api.startAnalysis(force))).action, 'replaced');
    assert.equal((await ok(api.getMeetingResult(key))).effective?.observations[0].body, 'Corrected');
    assert.equal(jira.calls.length, jiraCount);
    assert.equal(calls.length, 2);
    const usage = services.llmUsage.insights()[0];
    assert.equal(usage.requests, 2);
    assert.equal(usage.totalTokens?.tokens, 144);
    assert.equal(usage.reasoningTokens?.tokens, 14);
    assert.equal(usage.cachedInputTokens?.tokens, 8);
    assert.equal(services.llmUsage.snapshot().models[0].outputTokens, 24);
});

sqliteTest('invalid or lost responses, timeout and missing usage never retry or replace the saved packet', async t => {
    const { api, key, calls, mock, command, services } = await setup(t);
    mock.reply = async () => answer([]);
    const first = await ok(api.startAnalysis(await command()));
    assert.deepEqual((await ok(api.getMeetingResult(key))).original?.observations, []);
    const bad = ['{', 'x'.repeat(140000), ...[{ issue: 'fake' }, { kind: 'made_up' }, { segments: [42] },
        { certainty: 'sure' }, { match: 'manual' }, { text: '' }, { quote: 'fake' }].map(p => answer([{ ...observation, ...p }]))];
    for (const raw of bad) {
        mock.reply = async () => raw;
        assert.deepEqual(await api.startAnalysis(await command(true)), { ok: false, code: 'invalid' });
    }
    assert.equal(services.llmUsage.insights()[0].invalid, bad.length);
    mock.usage = undefined;
    for (const name of ['TimeoutError', 'Error']) {
        mock.reply = async () => { throw Object.assign(Error('fixture-secret-key'), { name }); };
        const p = await command(true);
        assert.deepEqual(await api.startAnalysis(p), { ok: false, code: 'uncertain' });
        assert.equal((await api.startAnalysis(p)).ok, false);
    }
    assert.equal(calls.length, bad.length + 3);
    const state = await ok(api.getProcessingState(key));
    assert.equal(state.latest?.status, 'failed');
    assert.equal(state.saved?.run, first.saved.run);
    assert.equal(services.llmUsage.insights()[0].inputTokens?.reported, bad.length + 1);
    assert.equal(services.llmUsage.insights()[0].timeout, 1);
});

sqliteTest('missing candidates, budget, cancellation and stale model, credentials, endpoint or speech block transport', async t => {
    const { api, key, calls, command, services, change } = await setup(t);
    const { ai, compatibleModels } = services;
    const first = await command();
    assert.equal((await api.startAnalysis({ ...first, signal: AbortSignal.abort() })).ok, false);
    ai.save({ ...credentials, model: 'gpt-4.1-mini' });
    assert.equal((await api.startAnalysis(first)).ok, false);
    const second = await command();
    ai.save({ ...credentials, model: 'gpt-4.1-mini', apiKey: 'changed-secret' });
    assert.equal((await api.startAnalysis(second)).ok, false);
    const profile = { name: 'Local', model: 'custom', baseUrl: 'https://one.invalid/v1', apiKey: 'local-secret' };
    const { id } = compatibleModels.save(undefined, profile);
    const p = { ...key, selection: { provider: id } };
    const { formVersion, destination } = await ok(api.previewAnalysis(p));
    assert.equal(destination.endpoint, profile.baseUrl + '/chat/completions');
    compatibleModels.save(id, { ...profile, baseUrl: 'https://two.invalid/v1' });
    assert.equal((await api.startAnalysis({ ...p, formVersion })).ok, false);
    assert.equal(ai.metadata().provider, credentials.provider);
    const old = await command();
    change('PIM-1234 needs approval.');
    assert.equal((await api.startAnalysis(old)).ok, false);
    change('PIM-1234 ' + 'Обсуждение '.repeat(4000));
    const big = await ok(api.previewAnalysis(p));
    assert.equal(big.state, 'over-budget');
    assert.equal((await api.startAnalysis({ ...p, formVersion: big.formVersion })).ok, false);
    change('No issue');
    assert.equal((await ok(api.previewAnalysis(key))).state, 'no-candidates');
    change('');
    assert.equal((await ok(api.previewAnalysis(key))).state, 'no-transcript');
    assert.equal(calls.length, 0);
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

for (const action of ['cancel', 'disable', 'jira', 'revoke', 'move', 'source', 'shutdown', 'sqlite']) {
    sqliteTest('running request guards deletion and concurrency during ' + action, async t => {
        const { api, services, plugins, key, mock, command, calls, controller, other, change, file, root } = await setup(t);
        const first = await ok(api.startAnalysis(await command()));
        const entered = deferred<void>(), finish = deferred<string>();
        mock.reply = () => { entered.resolve(); return finish.promise; };
        const cancel = new AbortController();
        const cmd = await command(true);
        const job = api.startAnalysis({ ...cmd, signal: cancel.signal });
        await entered.promise;
        assert.deepEqual(await api.startAnalysis(cmd), { ok: false, code: 'busy' });
        await assert.rejects(services.deleteMeeting(key.mid), { status: 409 });
        if (action === 'cancel') cancel.abort();
        if (action === 'disable') await plugins.setEnabled('issue-insights', false);
        if (action === 'jira') await plugins.setEnabled('jira', false);
        if (action === 'source') change('PIM-1234 changed');
        if (action === 'move') controller.setProject(key.mid, other);
        if (action === 'shutdown') await services.close();
        if (action === 'revoke') {
            const dir = join(root, 'plugins/jira-analytics');
            update(join(dir, readdirSync(dir).find(x => x.startsWith('state-'))!), x => {
                x.denied = [task]; x.revision = 'revoked';
            });
        }
        if (action === 'sqlite') {
            const db = new (require('node:sqlite').DatabaseSync)(file);
            db.exec("CREATE TRIGGER reject_result BEFORE INSERT ON result BEGIN SELECT RAISE(ABORT,'disk error'); END");
            db.close();
        }
        finish.resolve(answer());
        assert.equal((await job).ok, false);
        assert.equal(calls.length, 2);
        if (['sqlite', 'cancel', 'source'].includes(action)) {
            const state = await ok(api.getProcessingState(key));
            assert.equal(state.saved?.run, first.saved.run);
            assert.equal(state.latest?.status, action === 'cancel' ? 'cancelled' : 'failed');
            if (action === 'sqlite') assert.equal(services.llmUsage.insights()[0].totalTokens?.tokens, 144);
        }
    });
}

sqliteTest('independent selection supports reasoning and compatible profiles without touching Summary settings', async t => {
    const { api, services, calls, key, mock } = await setup(t);
    const profile = services.compatibleModels.save(undefined, { baseUrl: 'https://local.invalid/v1', name: 'Local', model: 'custom' });
    const before = services.ai.metadata();
    mock.reply = async () => answer([]);
    for (const selection of [{ provider: 'openai', model: 'gpt-5', effort: 'low' }, { provider: profile.id }]) {
        const p = { ...key, selection };
        const { formVersion } = await ok(api.previewAnalysis(p));
        await ok(api.startAnalysis({ ...p, formVersion }));
    }
    assert.equal(calls[0].reasoning_effort, 'low');
    assert.equal(calls[1].response_format, undefined);
    assert.deepEqual(services.ai.metadata(), before);
});

sqliteTest('process loss in transport leaves a durable interrupted attempt and never replays on startup', async t => {
    const root = temp(t);
    const files = archive(root);
    const { project, mids: [mid] } = files;
    const app = files.start();
    await app.services.ready;
    await app.plugins.setEnabled('jira', true);
    await provision(app, project);
    app.services.ai.save(credentials);
    await app.services.close();
    const { spawnSync } = await import('node:child_process');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
        const { Controller } = require('./src/core/meetings/controller');
        const { composeServices } = require('./src/server/composition');
        const [root, project, mid] = process.argv.slice(1);
        const services = composeServices(new Controller(root, () => { throw Error() }), {
            jiraFetch: async () => { throw Error() },
            aiFetch: async () => process.kill(process.pid, 'SIGKILL')
        });
        (async () => {
            await services.ready;
            const api = services.issueInsights, signal = new AbortController().signal;
            const key = { access: (await api.access(project, signal)).value, mid, signal };
            const { formVersion } = (await api.previewAnalysis(key)).value;
            await api.startAnalysis({ ...key, formVersion });
            await services.close();
        })().catch(() => process.exit(1));
    `, root, project, mid], { timeout: 15000 });
    assert.equal(child.signal, 'SIGKILL', String(child.stderr));
    let calls = 0;
    const reopened = files.start({}, async () => { calls++; throw Error(); });
    t.after(() => reopened.services.close());
    await reopened.services.ready;
    const key = { mid, signal, access: await ok(reopened.api.access(project, signal)) };
    assert.equal((await ok(reopened.api.previewAnalysis(key))).previous.latest?.status, 'interrupted');
    assert.equal(calls, 0);
});

sqliteTest('a Jira lifecycle change invalidates a reviewed operation even after reactivation', async t => {
    const { api, plugins, command, calls } = await setup(t);
    const review = await command();
    await plugins.setEnabled('jira', false);
    await plugins.setEnabled('jira', true);
    assert.equal((await api.startAnalysis(review)).ok, false);
    assert.equal(calls.length, 0);
});

sqliteTest('a disputed match stays out of verified history while a supported fact survives publication', async t => {
    const { api, key, calls, mock, command, dirs } = await setup(t);
    update(join(dirs[0], 'transcription.json'), x => {
        x.transcript.text = 'PIM-1234 needs access. PIM-2 is ready.';
        x.transcript.segments = [
            { start: 0, end: 1, text: 'PIM-1234 needs access.' },
            { start: 1, end: 2, text: 'PIM-2 is ready.' },
        ];
    });
    mock.reply = async () => answer([observation, { ...observation, issue: 'i2', text: 'Also needs access' }]);
    await ok(api.startAnalysis(await command()));
    const data = await ok(api.getMeetingResult(key));
    assert.deepEqual(data.original?.mentions.map(m => m.resolution.link), ['verified', 'ambiguous']);
    assert.equal(data.original?.observations.length, 2);
    const history = (issueId: string) => ok(api.getIssueHistory({ access: key.access, signal, issueId }));
    assert.equal((await history(task)).items.length, 1);
    assert.equal((await history('2')).items.length, 0);
    assert.equal(calls.length, 1);
});

sqliteTest('manual routes expose a scoped preview and reject stale reviews, extra fields and missing sources', async t => {
    const { plugins, key, change, calls, dirs } = await setup(t);
    const mid = key.mid;
    const route = (path: string, input: object) => plugins.route('issue-insights', path, mid, 'POST', async () => input);
    const form = { provider: 'openai', model: 'gpt-4.1', effort: 'default', force: false };
    const preview = await route('preview', form) as { state: string; formVersion: string };
    assert.equal(preview.state, 'ready');
    assert.doesNotMatch(JSON.stringify(preview), /ticket|transcriptVer|profileHash|fixture-secret|sourcesHash|needs access/i);
    const command = { ...form, formVersion: preview.formVersion };
    await assert.rejects(route('start', { ...command, access: key.access }), /Review/);
    await assert.rejects(route('start', { ...command, force: true }), /changed/);
    change('No candidates here.');
    await assert.rejects(route('start', command), /changed/);
    assert.equal((await route('preview', form) as { state: string }).state, 'no-candidates');
    const { unlinkSync } = await import('node:fs');
    unlinkSync(join(dirs[0], 'transcription.json'));
    await assert.rejects(route('preview', form), /Transcribe/);
    await plugins.setEnabled('issue-insights', false);
    await assert.rejects(route('start', command), /disabled/);
    assert.equal(calls.length, 0);
});

sqliteTest('recorded Insights destination survives global edits, never falls back and permits a reviewed override', async t => {
    const recorded = { provider: 'zai', model: 'glm-5.3-flash', effort: 'low' };
    const { api, key, services, calls, command } = await setup(t, recorded);
    const { ai } = services;
    assert.equal((await api.previewAnalysis(key)).ok, false);
    ai.save({ provider: 'zai', model: 'glm-5.4', apiKey: 'zai-secret', activate: false });
    const reviewed = await command();
    ai.remove('zai');
    assert.equal((await api.startAnalysis(reviewed)).ok, false);
    assert.equal((await api.previewAnalysis(key)).ok, false);
    const explicit = { ...key, selection: { provider: 'openai', model: 'gpt-4.1' } };
    assert.equal((await ok(api.previewAnalysis(explicit))).destination.model, 'gpt-4.1');
    assert.equal(calls.length, 0);
    ai.save({ provider: 'zai', model: 'glm-4.7', apiKey: 'new-secret', activate: false });
    const next = await command();
    assert.equal((await api.startAnalysis({ ...next, selection: recorded })).ok, false);
    await ok(api.startAnalysis(next));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, recorded.model);
    assert.equal(calls[0].reasoning_effort, recorded.effort);
    assert.equal(ai.metadata().provider, 'openai');
});
