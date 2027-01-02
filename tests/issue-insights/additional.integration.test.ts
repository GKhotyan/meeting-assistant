import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { scenarioStorageKey } from '../../src/plugins/ai-screen-analysis/scenario';
import { issuesKey } from '../../src/plugins/jira/meeting-issues';
import { Controller } from '../../src/core/meetings/controller';
import { jiraCardAccess } from '../../src/server/jira-card-access';
import { composeServices } from '../../src/server/composition';
import { Scheduler, readSchedules } from '../../src/core/scheduling/schedules';
import { archive, provision } from './application';
import { ok, signal, sqliteTest, temp } from './fixture';
import { issue, range } from '../plugins/jira-analytics-fixtures';

const jql = '(summary ~ "order by" OR status = 101) OR status = 106 ORDER BY updated DESC';
const selection = { enabled: true as const, mode: 'jql' as const, jql, summary: true, insights: true };
const speech = 'По импорту карточек пока не можем закончить тестирование. Ждём примеры некорректных файлов.';
const launch = { botName: 'Bot', meetingUrl: 'https://zoom.us/j/12345678901' };
function card(id: number, status = '106') {
    const row = issue(id, 1, undefined, 1, ['101', status]);
    return { ...row, key: 'PIM-' + id, fields: { ...row.fields, summary: id === 21 ? 'Импорт карточек' : 'Other',
        description: { type: 'doc', content: [{ type: 'text', text: 'Примеры некорректных файлов' }] } } };
}

async function setup(t: TestContext, response = 'Notes') {
    const root = temp(t);
    const files = archive(root);
    const { jira, project, mids: [mid] } = files;
    const worker = Object.assign(new EventEmitter(), { send() {}, kill() {} });
    const controller = new Controller(root, () => worker);
    const scheduler = new Scheduler(root, controller);
    const requests: { content: string }[][] = [];
    const services = composeServices(controller, {
        deepgramFetch: async () => Response.json({ results: {
            channels: [{ alternatives: [{ transcript: speech }] }],
            utterances: [{ start: 0, end: 9, transcript: speech }],
        } }),
        aiFetch: async (_, init) => {
            requests.push(JSON.parse(String(init?.body)).messages);
            return Response.json({ choices: [{ message: { content: response }, finish_reason: 'stop' }] });
        },
        jiraFetch: jira.jiraFetch, schedules: () => scheduler.list(),
    });
    const { plugins, issueInsights: api } = services;
    t.after(() => services.close());
    await services.ready;
    await plugins.setEnabled('jira', true);
    jira.override = ({ path }) => path.startsWith('project/') && !path.endsWith('/statuses')
        ? Response.json({ id: '27', key: 'PIM', name: 'PIM' }) : undefined;
    await plugins.route('jira', 'project-link', '', 'PUT', async () => ({ projectId: project, key: 'PIM' }));
    const options = (data?: object) => plugins.routeProject('jira', 'additional-options', project,
        data ? 'POST' : 'GET', async () => data) as Promise<any>;
    const { scopeVersion, formVersion } = await options();
    const config = { ...selection, scopeVersion };
    const manual = (data?: object, id = mid) => plugins.route('jira', 'additional', id,
        data ? 'POST' : 'GET', async () => data) as Promise<any>;
    async function fetchManual(value: object = config, id = mid) {
        const { review } = await manual({ action: 'review', config: value, formVersion: (await manual(undefined, id)).formVersion }, id);
        return manual({ action: 'fetch', config: value, review }, id);
    }
    const rule = { ...launch, name: 'Daily', weekdays: [1], time: '10:00', timeZone: 'UTC', recordingMode: 'audio' as const };
    return { ...files, requests, root, mid, scheduler, controller, worker, services, plugins, api, config, manual,
        fetchManual, options, formVersion, rule };
}

test('disabled and legacy rules stay inert, invalid selections fail before search', async t => {
    const { scheduler, root, rule, controller, worker, services, options, config, project, jira } = await setup(t);
    const old = scheduler.create({ ...rule, projectId: project });
    const fresh = scheduler.create({ ...rule, projectId: project, jiraAdditional: null });
    assert.equal(readSchedules(root)[0].jiraAdditional, undefined);
    const n = jira.calls.length;
    for (const id of [old.id, fresh.id]) {
        await controller.startSession(launch, id);
        worker.emit('message', { type: 'status', status: 'recording' });
        await delay(15);
        worker.emit('message', { type: 'done' });
        worker.emit('exit', 0);
    }
    assert.equal(readdirSync(join(root, 'plugins/jira')).some(x => x.startsWith('additional-')), false);
    for (const change of [{ mode: 'statuses', statusIds: [], jql: undefined }, { summary: false, insights: false },
        { jql: 'status=1) OR (project=ANY' }, { jql: 'status=1 ORDER BY id OR project = OTHER' }, { jql: '' }])
        await assert.rejects(options({ action: 'validate', config: { ...config, ...change } }));
    assert.equal(jira.calls.length, n);
    await services.close();
});

test('recording captures the launch configuration once, manual selection cannot overwrite the original', async t => {
    const { config, root, project, controller, scheduler, worker, plugins, rule, jira, manual, fetchManual } = await setup(t);
    jira.rows.splice(0, 1, ...Array.from({ length: 28 }, (_, i) => card(i + 1)));
    const saved = scheduler.create({ ...rule, projectId: project, jiraAdditional: config });
    assert.deepEqual(readSchedules(root)[0].jiraAdditional, config);
    const { id } = await controller.startSession(launch, saved.id);
    scheduler.update(saved.id, { jiraAdditional: { ...config, jql: 'status = 8' } });
    worker.emit('message', { type: 'status', status: 'recording' });
    await controller.events.dispatch({ type: 'meeting.started', meetingId: id, occurredAt: new Date().toISOString() });
    for (let i = 0; i < 80 && !(await manual(undefined, id)).start; i++) await delay(10);
    worker.emit('message', { type: 'done' });
    worker.emit('exit', 0);
    const state = await manual(undefined, id);
    assert.deepEqual(state.startFilter, config);
    assert.equal(state.start.count, 28);
    assert.equal(state.issues.length, 28);
    assert.equal(state.start.status, 'Completed');
    const searches = jira.calls.filter(c => c.path === 'search/jql');
    assert.equal(searches.length, 2);
    assert.equal(searches[0].body.jql, 'project = 27 AND ((summary ~ "order by" OR status = 101) OR status = 106) ORDER BY updated DESC');
    assert.equal(searches[1].body.nextPageToken, '25');
    const before = await plugins.beforeSummaryGeneration(id);
    assert.match(JSON.stringify(before), /In Test/);
    jira.rows.splice(0, 28, card(1, '8'));
    const fresh = await fetchManual(config, id);
    assert.equal(fresh.start.fingerprint, state.start.fingerprint);
    assert.equal(fresh.manual.count, 1);
    assert.equal(fresh.selected, 'manual');
    assert.deepEqual(fresh.manualFilter, config);
    assert.deepEqual(fresh.issues.map((issue: { key: string }) => issue.key), ['PIM-1']);
    await manual({ action: 'select', selected: 'start', formVersion: fresh.formVersion }, id);
    assert.deepEqual(await plugins.beforeSummaryGeneration(id), before);
});

sqliteTest('PIM Daily without screen or key retains the entire transcript and Delivery candidates without observations', async t => {
    const app = await setup(t);
    const { mid, dirs, jira, api, plugins, fetchManual, project, config } = app;
    const access = await provision(app, project, '');
    const file = join(dirs[0], 'transcription.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const text = speech;
    saved.transcript.text = saved.transcript.segments[0].text = text;
    writeFileSync(file, JSON.stringify(saved));
    jira.rows.splice(0, 1, card(21), card(22, '101'));
    await fetchManual({ ...config, summary: false });
    const n = jira.calls.length;
    const c = await ok(api.extractContext({ access, mid, signal }));
    assert.equal(c.text, text);
    assert.deepEqual(c.segments.map(s => [s.index, s.text]), [[0, text]]);
    assert.deepEqual([c.mentions, c.displays, c.fragments], [[], [], []]);
    assert.deepEqual(c.issues.map(i => i.key), ['PIM-21', 'PIM-22']);
    assert.equal(c.issues[0].additional?.description, 'Примеры некорректных файлов');
    assert.deepEqual(c.issues[0].candidateIds, ['21']);
    assert.equal((await plugins.beforeSummaryGeneration(mid)).fragments.length, 0);
    assert.equal(jira.calls.length, n);
    await plugins.setEnabled('issue-insights', false);
    assert.equal((await api.extractContext({ access, mid, signal })).ok, false);
});

test('two manual summaries use the reviewed historical version and store only its reference', async t => {
    const { requests, config, services, mid, fetchManual, jira, dirs } = await setup(t);
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    jira.rows.splice(0, 1, card(21));
    const saved = await fetchManual({ ...config, insights: false });
    const calls = jira.calls.length;
    jira.rows[0] = card(21, '8');
    for (const regenerate of [false, true]) {
        const { formVersion } = await services.summaries.form(mid);
        await services.summaries.start(mid, { formVersion, regenerate });
        while (services.summaries.isRunning(mid)) await delay(10);
        assert.equal(services.summaries.get(mid).status, 'completed');
        const [system, user] = requests.at(-1)!;
        assert.match(system.content, /status alone/i);
        assert.doesNotMatch(system.content, /Импорт карточек/);
        assert.match(user.content, /In Test/);
        assert.match(user.content, /Импорт карточек/);
    }
    const result = readFileSync(join(dirs[0], 'summary.json'), 'utf8');
    assert.ok(result.includes(saved.manual.fingerprint));
    assert.ok(!result.includes('Импорт карточек'));
    assert.equal(jira.calls.length, calls);
    await fetchManual({ ...config, insights: false });
    assert.equal(services.summaries.get(mid).stale, true);
});

test('status IDs span workflows, paging limits and text truncation are visible, empty success is distinct', async t => {
    const { config, options, formVersion, jira, fetchManual, manual, plugins, mid } = await setup(t);
    const { statuses } = await options({ action: 'statuses', formVersion });
    assert.equal(statuses.filter((s: { id: string }) => s.id === '101').length, 1);
    const byStatus = { ...config, mode: 'statuses', statusIds: ['106', '101'] };
    jira.rows.splice(0, 1, ...Array.from({ length: 60 }, (_, i) => card(i + 1)));
    const limited = await fetchManual(byStatus);
    assert.equal(limited.manual.status, 'Partial');
    assert.equal(limited.manual.count, 50);
    assert.equal(jira.calls.at(-1)?.body.jql, 'project = 27 AND status IN (106, 101) ORDER BY id ASC');
    const long = card(21);
    long.fields.description.content[0].text = 'x'.repeat(3000);
    jira.rows.splice(0, 60, long);
    assert.ok((await fetchManual(byStatus)).manual.reasons.includes('text truncated'));
    jira.rows[0].fields.project.id = '77';
    jira.override = () => Response.json({ issues: jira.rows, isLast: true });
    const before = await plugins.beforeSummaryGeneration(mid);
    await assert.rejects(fetchManual(byStatus));
    assert.equal((await manual()).status, 'Failed');
    assert.deepEqual(await plugins.beforeSummaryGeneration(mid), before);
    jira.override = () => Response.json({ issues: [], isLast: true });
    const empty = await fetchManual(byStatus);
    assert.equal(empty.manual.count, 0);
    assert.equal(empty.manual.status, 'Completed');
    jira.override = () => new Response('secret query rejected', { status: 400 });
    await assert.rejects(fetchManual(), /rejected this query/);
    assert.equal((await manual()).manual.fingerprint, empty.manual.fingerprint);
});

test('manual review binds destination, parameters and prior output, credentials and project moves revoke access', async t => {
    const { mid, manual, config, plugins, controller, other, fetchManual, connection, jira } = await setup(t);
    jira.rows.splice(0, 1, card(21));
    const { review } = await manual({ action: 'review', config, formVersion: (await manual()).formVersion });
    const calls = jira.calls.length;
    await assert.rejects(manual({ action: 'fetch', config: { ...config, jql: 'status = 8' }, review }));
    await assert.rejects(manual({ action: 'fetch', config }));
    assert.equal(jira.calls.length, calls);
    await fetchManual();
    await assert.rejects(manual({ action: 'fetch', config, review }));
    const current = await manual();
    const next = await manual({ action: 'review', config, formVersion: current.formVersion });
    connection.save({ ...jira.connection, apiToken: 'rotated-token' });
    await assert.rejects(manual({ action: 'fetch', config, review: next.review }));
    assert.equal(jira.calls.length, calls + 1);
    assert.equal((await plugins.beforeSummaryGeneration(mid)).fragments.length, 0);
    connection.save(jira.connection);
    await plugins.route('jira', 'project-link', '', 'PUT', async () => ({ projectId: other, key: 'PIM' }));
    controller.setProject(mid, other);
    assert.equal((await plugins.beforeSummaryGeneration(mid)).fragments.length, 0);
    assert.equal((await manual()).manual, undefined);
});

test('restart, storage accounting, media-only cleanup and full deletion while disabled', async t => {
    const { root, mid, createdMs, start, services, plugins, fetchManual, jira } = await setup(t);
    jira.rows.splice(0, 1, card(21));
    const bytes = async () => (await services.measureStorage()).pluginResultBytes;
    const before = await bytes();
    await fetchManual();
    assert.ok(await bytes() > before);
    const files = () => readdirSync(join(root, 'plugins', 'jira')).filter(name => name.startsWith('additional-'));
    assert.equal(files().length, 1);
    const raw = readFileSync(join(root, 'plugins', 'jira', files()[0]), 'utf8');
    assert.ok(!raw.includes(jira.connection.apiToken) && !raw.includes(jql));
    const { manual } = JSON.parse(raw);
    assert.equal(manual.meetingStartedAt, null);
    assert.ok(Date.parse(manual.receivedAt) >= Date.parse(manual.requestedAt));
    assert.ok(Date.parse(manual.receivedAt) > Date.parse(manual.meetingCreatedAt));
    const preview = await services.cleanup.preview({ days: 1, types: ['audio'], protectAudio: true }, createdMs(1000));
    assert.ok((await services.cleanup.execute(preview.token, createdMs(1000))).deletedFiles > 0);
    const context = await plugins.beforeSummaryGeneration(mid);
    assert.ok(context.fragments.length);
    await services.close();
    const calls = jira.calls.length;
    const app = start();
    t.after(() => app.services.close());
    await app.services.ready;
    assert.deepEqual(await app.plugins.beforeSummaryGeneration(mid), context);
    assert.equal(jira.calls.length, calls);
    await app.plugins.setEnabled('jira', false);
    await app.services.deleteMeeting(mid);
    assert.equal((await app.services.measureStorage()).pluginResultBytes, before);
    assert.deepEqual(files(), []);
});

test('failure, cancelled join, early completion and disable never retry or stop the recorder', async t => {
    const { scheduler, controller, worker, project, config, rule, manual, jira, plugins } = await setup(t);
    const saved = scheduler.create({ ...rule, projectId: project, jiraAdditional: config });
    for (const reason of ['join', 'failure', 'completed', 'disabled', 'worker-error', 'credentials']) {
        const { id } = await controller.startSession(launch, saved.id);
        const before = jira.calls.length;
        const finish = (error?: string) => {
            worker.emit('message', { type: 'done', error });
            worker.emit('exit', 0);
        };
        if (reason === 'join') {
            finish();
            assert.equal(jira.calls.length, before);
            continue;
        }
        let release!: () => void;
        jira.override = () => reason === 'failure' ? new Response(null, { status: 503 }) :
            new Promise<Response>(resolve => { release = () => resolve(Response.json({ issues: [], isLast: true })); });
        worker.emit('message', { type: 'status', status: 'recording' });
        for (let i = 0; i < 100 && jira.calls.length === before; i++) await delay(10);
        assert.equal(jira.calls.length, before + 1);
        assert.equal(controller.getSession(id)?.status, 'recording');
        if (reason === 'disabled') {
            await plugins.setEnabled('jira', false);
            await plugins.setEnabled('jira', true);
        }
        if (reason === 'completed' || reason === 'worker-error') finish(reason === 'worker-error' ? 'failure' : undefined);
        if (reason === 'credentials') {
            const connection = { ...jira.connection, apiToken: 'changed' };
            await plugins.route('jira', 'connection', '', 'PUT', async () => connection);
            release();
            await delay(20);
            await plugins.route('jira', 'connection', '', 'PUT', async () => jira.connection);
        }
        for (let i = 0; i < 100 && (await manual(undefined, id)).status === 'Fetching'; i++) await delay(10);
        const state = await manual(undefined, id);
        assert.equal(state.status, 'Failed', reason);
        assert.equal(state.start, undefined);
        if (reason !== 'failure' && reason !== 'credentials') {
            assert.equal(jira.calls.at(-1)?.signal.aborted, true);
            release();
        }
        if (reason !== 'completed' && reason !== 'worker-error') finish();
        assert.equal(jira.calls.length, before + 1);
    }
});

test('low reserve blocks manual work before transport and keeps the previous snapshot readable', async t => {
    const { mid, start, config, fetchManual, jira, services } = await setup(t);
    jira.rows.splice(0, 1, card(21));
    const previous = await fetchManual();
    await services.close();
    const low = start({ policy: { minimumFreeBytes: 2 ** 50, finalizationReserveBytes: 4096 } });
    t.after(() => low.services.close());
    await low.services.ready;
    const manual = (data?: object) => low.plugins.route('jira', 'additional', mid, data ? 'POST' : 'GET', async () => data) as Promise<any>;
    const { review } = await manual({ action: 'review', config, formVersion: (await manual()).formVersion });
    const before = jira.calls.length;
    await assert.rejects(manual({ action: 'fetch', config, review }), /storage/);
    assert.equal((await manual()).manual.fingerprint, previous.manual.fingerprint);
    assert.equal(jira.calls.length, before);
});

sqliteTest('explicit mentions outside the query survive, matching keys have one candidate with distinct provenance', async t => {
    const app = await setup(t);
    const { api, project, jira, config, fetchManual, mid, plugins } = app;
    const access = await provision(app, project, '');
    const extract = () => ok(api.extractContext({ mid, access, signal }));
    const baseline = await extract();
    jira.rows.splice(0, 1, card(1234), card(21));
    await fetchManual({ ...config, insights: false });
    assert.equal((await extract()).versions.fingerprint, baseline.versions.fingerprint);
    await fetchManual();
    const c = await extract();
    assert.deepEqual(c.mentions, baseline.mentions);
    assert.notEqual(c.versions.fingerprint, baseline.versions.fingerprint);
    assert.deepEqual(c.issues.map(i => [i.key, i.speechRefs.length, i.additional?.id]),
        [['PIM-1234', 2, '1234'], ['PIM-2', 1, undefined], ['PIM-21', 0, '21']]);
    assert.equal((await api.getIssueHistory({ access, signal, issueId: '21' })).ok, false);
    await plugins.setEnabled('jira', false);
    assert.equal((await extract()).additional, undefined);
});

test('deadline and shutdown cancel an unresponsive transport without deleting the last success', async t => {
    const { mid, services, start, jira, fetchManual, manual } = await setup(t);
    jira.rows.splice(0, 1, card(21));
    const first = await fetchManual();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 20000 ? 30 : ms));
    jira.override = () => new Promise<Response>(() => {});
    await assert.rejects(fetchManual(), /timed out/);
    clock.mock.restore();
    assert.equal((await manual()).manual.fingerprint, first.manual.fingerprint);
    const count = jira.calls.length;
    const pending = assert.rejects(fetchManual());
    while (jira.calls.length === count) await delay(5);
    await assert.rejects(services.deleteMeeting(mid));
    await services.close();
    await pending;
    const restarted = start();
    t.after(() => restarted.services.close());
    await restarted.services.ready;
    const stored = await restarted.plugins.route('jira', 'additional', mid) as typeof first;
    assert.equal(stored.manual.fingerprint, first.manual.fingerprint);
    assert.equal(stored.status, 'Failed');
    assert.equal(jira.calls.length, count + 1);
});

test('recording start rejects stale credentials without transport or a misleading empty success', async t => {
    const { config, scheduler, controller, worker, jira, connection, rule, project, manual } = await setup(t);
    const saved = scheduler.create({ ...rule, projectId: project, jiraAdditional: config });
    const { id } = await controller.startSession(launch, saved.id);
    const requests = jira.calls.length;
    connection.save({ ...jira.connection, apiToken: 'replacement' });
    worker.emit('message', { type: 'status', status: 'recording' });
    for (let i = 0; i < 80 && (await manual(undefined, id)).status !== 'Failed'; i++) await delay(10);
    const state = await manual(undefined, id);
    assert.equal(state.status, 'Failed');
    assert.equal(state.start, undefined);
    assert.equal(jira.calls.length, requests);
    worker.emit('message', { type: 'done' });
    worker.emit('exit', 0);
});

test('rejected publication keeps the original file, with no pending temporary data', async t => {
    const root = temp(t);
    const { ScopedStore } = await import('../../src/infrastructure/storage/scoped-store');
    const storage = new ScopedStore(root);
    const path = ['plugins', 'jira', 'additional-abc.json'];
    storage.write(path, { previous: true });
    await assert.rejects(storage.writeDeferred(path, { pending: true }, () => { throw Error('revoked'); }), /revoked/);
    assert.deepEqual(storage.read(path), { previous: true });
    assert.deepEqual(readdirSync(join(root, 'plugins', 'jira')), ['additional-abc.json']);
});

sqliteTest('PIM Daily recording → saved start snapshot → scheduled Summary and local extraction share a version', async t => {
    const app = await setup(t);
    const { project, controller, services, scheduler, worker, api, jira, requests, manual, rule, config } = app;
    const access = await provision(app, project, '');
    services.deepgram.save('fixture-stt-secret');
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    jira.rows.splice(0, 1, card(21), card(22, '101'));
    const saved = scheduler.create({ ...rule, name: 'PIM Daily', projectId: project, summaryPrompt: 'Original prompt',
        jiraAdditional: config, automation: { enabled: true, steps: [{ id: 'core:deepgram' }, { id: 'core:summary' }] } });
    const calls = jira.calls.length;
    const { id } = await controller.startSession(launch, saved.id);
    worker.emit('message', { type: 'status', status: 'recording' });
    for (let i = 0; i < 80 && !(await manual(undefined, id)).start; i++) await delay(10);
    const stamp = (await manual(undefined, id)).start.fingerprint;
    scheduler.update(saved.id, { jiraAdditional: null, summaryPrompt: 'Changed' });
    jira.rows.splice(0, 2, card(21, '8'));
    writeFileSync(join(controller.getSessionDirectory(id), 'audio.webm'), 'audio');
    worker.emit('message', { type: 'done', files: [
        { id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready', bytes: 5, startedAtMs: Date.now() },
    ] });
    worker.emit('exit', 0);
    for (let i = 0; i < 200 && services.automation.isRunning(id); i++) await delay(10);
    const run = services.automation.status(id);
    assert.equal(run?.status, 'completed', run?.error);
    const result = services.summaries.get(id).result;
    assert.equal(result?.prompt, 'Original prompt');
    assert.equal(result?.additionalContext?.[0].content, stamp);
    const context = await ok(api.extractContext({ mid: id, access, signal }));
    assert.equal(context.text, speech);
    assert.equal(context.segments[0].index, 0);
    assert.equal(context.additional?.sourceVersion, stamp);
    assert.equal(context.issues.length, 2);
    assert.equal(context.issues[0].additional?.status, 'In Test');
    assert.equal(context.mentions.length, 0);
    assert.equal(context.displays.length, 0);
    assert.equal(requests.length, 1);
    assert.match(requests[0][1].content, /Примеры некорректных файлов/);
    assert.equal(jira.calls.length, calls + 1);
});

test('a live scheduled launch during plugin startup keeps its original rule and triggers only after confirmation', async t => {
    const { root, services, rule, config, project, jira } = await setup(t);
    await services.close();
    jira.rows.splice(0, 1, card(21));
    const worker = Object.assign(new EventEmitter(), { send() {}, kill() {} });
    const controller = new Controller(root, () => worker);
    const scheduler = new Scheduler(root, controller);
    const saved = scheduler.create({ ...rule, projectId: project, jiraAdditional: config });
    const calls = jira.calls.length;
    const server = composeServices(controller, { schedules: () => scheduler.list(), jiraFetch: jira.jiraFetch });
    t.after(() => server.close());
    await controller.startSession(launch, saved.id);
    scheduler.update(saved.id, { jiraAdditional: null });
    await server.ready;
    assert.equal(jira.calls.length, calls);
    worker.emit('message', { type: 'status', status: 'recording' });
    for (let i = 0; i < 50 && jira.calls.length === calls; i++) await delay(10);
    worker.emit('message', { type: 'done' });
    worker.emit('exit', 0);
    assert.equal(jira.calls.length, calls + 1);
});

sqliteTest('Delivery write proof is meeting scoped, Analytics unlocks history by stable ID after rename', async t => {
    const app = await setup(t, JSON.stringify({ observations: [{
        issue: 'i1', kind: 'blocker', text: 'Тестирование ждёт примеров файлов.', match: 'semantic',
        segments: [0], certainty: 'reported', state: 'active',
    }] }));
    const { api, mid, project, dirs, services, plugins, jira, fetchManual, requests } = app;
    const access = await provision(app, project, '');
    const key = { mid, access, signal };
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    const file = join(dirs[0], 'transcription.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.transcript.text = speech;
    saved.transcript.segments = [];
    writeFileSync(file, JSON.stringify(saved));
    jira.rows.splice(0, 1, card(21), card(22));
    await fetchManual();
    const before = await ok(api.previewAnalysis(key));
    await fetchManual();
    assert.equal((await api.startAnalysis({ ...key, formVersion: before.formVersion })).ok, false);
    const calls = jira.calls.length;
    const { formVersion } = await ok(api.previewAnalysis(key));
    await ok(api.startAnalysis({ ...key, formVersion }));
    assert.equal(jira.calls.length, calls);
    assert.equal(requests.length, 1);
    assert.equal(requests[0][1].content.split(speech).length, 2);
    assert.equal((await api.getIssueHistory({ access, signal, issueId: '21' })).ok, false);
    assert.equal((await api.getMeetingResult(key)).ok, false);
    await fetchManual();
    const updated = await ok(api.previewAnalysis(key));
    assert.equal(updated.reusable, true);
    assert.equal((await ok(api.startAnalysis({ ...key, formVersion: updated.formVersion }))).action, 'reuse');
    jira.rows.splice(0, 2, { ...card(21, '8'), key: 'PIM-987' });
    const route = (path: string, method = 'GET', value = {}) =>
        plugins.routeProject('jira-analytics', path, project, method, async () => value) as Promise<any>;
    const { bindingRevision, prefsRevision, catalogRevision } = await route('state');
    const input = { action: 'sync', bindingRevision, prefsRevision, catalogRevision,
        start: new Date(range.startMs).toISOString(), end: new Date(range.endMs).toISOString() };
    const form = await route('form', 'GET', input);
    const { runId } = await route('sync', 'POST', { ...input, formVersion: form.formVersion });
    for (let i = 0; i < 500; i++) {
        const progress = await route('progress', 'GET', { runId });
        if (progress.status === 'running') { await delay(10); continue; }
        assert.equal(progress.status, 'succeeded', JSON.stringify(progress));
        break;
    }
    const next = await ok(api.access(project, signal));
    const history = await ok(api.getIssueHistory({ access: next, signal, issueId: '21' }));
    assert.equal(history.items.length, 1);
    assert.equal(history.items[0].kind, 'blocker');
    assert.equal(history.items[0].evidence[0].quote, speech);
    assert.equal(history.items[0].evidence[0].startMs, null);
    const detail = await ok(api.getMeetingResult({ ...key, access: next }));
    const locator = detail.original!.mentions[0].locator;
    assert.ok(locator.channel === 'transcript' && locator.basis?.match === 'semantic');
    assert.equal(requests.length, 1);
});

sqliteTest('a later Jira denial prevents reuse of an old Delivery snapshot for extraction', async t => {
    const app = await setup(t);
    const { api, mid, project, jira, fetchManual, services, requests } = app;
    const access = await provision(app, project, '');
    const key = { mid, access, signal };
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    jira.rows.splice(0, 1, card(21));
    await fetchManual();
    const before = await ok(api.previewAnalysis(key));
    assert.equal(before.additional, 'Completed');
    jira.override = () => new Response(null, { status: 403 });
    await assert.rejects(fetchManual());
    assert.equal((await api.startAnalysis({ ...key, formVersion: before.formVersion })).ok, false);
    assert.equal((await ok(api.previewAnalysis(key))).additional, undefined);
    assert.equal(requests.length, 0);
});

for (const source of ['ai-screen-analysis', 'transcript']) {
    sqliteTest('verified Jira card outside Analytics allows extraction and meeting view via ' + source, async t => {
        const screen = source === 'ai-screen-analysis';
        const app = await setup(t, JSON.stringify({ observations: [{
            issue: 'i1', kind: 'blocker', text: 'Тестирование ждёт файлов.', match: screen ? 'screen' : 'explicit',
            segments: [0], certainty: 'reported',
        }] }));
        const { api, mid, project, dirs, services, plugins, jira, requests, root } = app;
        await provision(app, project, '');
        // Pre-4.3 installations used a random scope revision independent of the link.
        const dir = join(root, 'plugins/jira-analytics');
        const record = (prefix: string) => join(dir, readdirSync(dir).find(x => x.startsWith(prefix))!);
        for (const prefix of ['binding-', 'state-']) {
            const path = record(prefix);
            writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), scopeRevision: 'legacy' }));
        }
        const access = await ok(api.access(project, signal));
        assert.equal(access.scope.scopeRev, 'legacy');
        const key = { mid, access, signal };
        services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
        const file = join(dirs[0], 'transcription.json');
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        saved.transcript.text = saved.transcript.segments[0].text = (screen ? '' : 'PIM-21 ') + speech;
        writeFileSync(file, JSON.stringify(saved));
        const store = new ScopedStore(root);
        if (screen) {
            await plugins.setEnabled(source, true);
            store.write(['plugins', source, scenarioStorageKey('jira-issue-keys', mid) + '.json'], {
                status: 'completed', result: { provider: 'fixture', model: 'vision', screenshots: 1,
                    detections: [{ issueKey: 'PIM-21', frames: [{ number: 1, capturedAtMs: 10000 }] }],
                    timeline: { intervals: [{ issueKey: 'PIM-21', firstSeenUnixMs: 10000, lastSeenUnixMs: 10000,
                        endCaptureUnixMs: 25000, endEstimated: true, audioStartOffsetMs: 0, audioLastSeenOffsetMs: 0 }] },
                },
            });
        }
        let projectId = '77';
        jira.override = ({ path }) => path === 'issue/PIM-21' ? Response.json({
            id: '89231', key: 'PIM-21', fields: { project: { id: projectId }, summary: 'Импорт карточек' },
        }) : undefined;
        async function collect() {
            const result = await plugins.route('jira', 'issue-sources', mid) as any;
            const formVersion = result.sources.find((s: { id: string }) => s.id === source).formVersion;
            const response = await plugins.route('jira', 'issue-sources', mid, 'POST', async () => ({ source, formVersion }));
            assert.doesNotMatch(JSON.stringify(response), /89231|seal/);
        }
        const ids = async () => (await ok(api.extractContext(key))).issues.flatMap(i => i.candidateIds);
        await collect();
        assert.equal((await api.extractContext(key)).ok, false);
        key.access = await ok(api.access(project, signal));
        assert.deepEqual(await ids(), []);
        projectId = '27';
        await collect();
        key.access = await ok(api.access(project, signal));
        assert.deepEqual(await ids(), ['89231']);
        const path = ['plugins', 'jira', issuesKey(mid, source) + '.json'];
        const snapshot = store.read(path) as any;
        const before = await ok(api.previewAnalysis(key));
        store.write(path, { ...snapshot, proof: { ...snapshot.proof, ids: { 'PIM-21': '999' } } });
        assert.deepEqual(await ids(), []);
        assert.equal((await api.startAnalysis({ ...key, formVersion: before.formVersion })).ok, false);
        assert.equal(requests.length, 0);
        store.write(path, snapshot);
        const calls = jira.calls.length;
        await ok(api.startAnalysis({ ...key, formVersion: (await ok(api.previewAnalysis(key))).formVersion }));
        assert.equal(requests.length, 1);
        assert.match(requests[0][1].content, /Импорт карточек/);
        assert.doesNotMatch(requests[0][1].content, /89231|seal/);
        assert.equal(jira.calls.length, calls);
        assert.equal((await api.getIssueHistory({ access: key.access, signal, issueId: '89231' })).ok, false);
        assert.equal((await api.getMeetingResult(key)).ok, false);
        const status = await plugins.route('issue-insights', 'status', mid) as {
            latest: string; saved: { model: string; counts?: unknown };
        };
        assert.equal(status.latest, 'succeeded');
        assert.equal(status.saved.model, 'gpt-4.1');
        assert.deepEqual(status.saved.counts, { observations: 1, issues: 1, unlinked: 0, blockers: 1, decisions: 0, risks: 0 });
        assert.doesNotMatch(JSON.stringify(status), /89231|PIM-21|fixture-ai-secret/);
        const view = await plugins.route('issue-insights', 'observations', mid) as Record<string, unknown>;
        assert.equal(view.limited, false);
        assert.match(JSON.stringify(view.groups), /Импорт карточек/);
        assert.match(JSON.stringify(view.groups), /Тестирование ждёт файлов/);
        assert.doesNotMatch(JSON.stringify(view), /89231|fixture-ai-secret/);
        const beforeRead = readFileSync(app.file);
        const snapshotFile = record('snapshot-');
        const stale = JSON.parse(readFileSync(snapshotFile, 'utf8'));
        stale.credentialTag = 'f'.repeat(64);
        writeFileSync(snapshotFile, JSON.stringify(stale));
        const get = () => plugins.route('issue-insights', 'observations', mid) as Promise<typeof view>;
        assert.deepEqual((await get()).groups, view.groups);
        await plugins.setEnabled('jira-analytics', false);
        assert.deepEqual((await get()).groups, view.groups);
        const state = record('state-');
        const policy = JSON.parse(readFileSync(state, 'utf8'));
        writeFileSync(state, JSON.stringify({ ...policy, denied: ['89231'] }));
        assert.deepEqual((await get()).groups, []);
        writeFileSync(state, JSON.stringify({ ...policy, restricted: true }));
        await assert.rejects(get(), { status: 409 });
        writeFileSync(state, JSON.stringify(policy));
        assert.deepEqual((await get()).groups, view.groups);
        assert.deepEqual(readFileSync(app.file), beforeRead);
        store.write(path, { ...snapshot, proof: undefined });
        const hidden = await plugins.route('issue-insights', 'observations', mid) as typeof view;
        assert.deepEqual(hidden.groups, []);
        assert.equal(hidden.limited, true);
        assert.doesNotMatch(JSON.stringify(hidden), /89231|PIM-21|fixture-ai-secret|Тестирование|Импорт карточек/);
        assert.equal(jira.calls.length, calls);

    });
}

sqliteTest('a Delivery-only issue does not hide independently readable observations in the same meeting', async t => {
    const app = await setup(t, JSON.stringify({ observations: [
        { issue: 'i1', kind: 'decision', text: 'Keep the earlier option.', match: 'explicit', segments: [0], certainty: 'reported' },
        { issue: 'i2', kind: 'blocker', text: 'Restricted fixture finding.', match: 'explicit', segments: [1], certainty: 'reported' },
    ] }));
    const { api, mid, project, dirs, services, plugins, jira, requests, fetchManual } = app;
    const access = await provision(app, project, '');
    const key = { mid, access, signal };
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    const file = join(dirs[0], 'transcription.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.transcript.segments = [
        { text: 'PIM-1234 can keep the earlier option.', start: 5, end: 9 },
        { text: 'PIM-21 restricted fixture discussion.', start: 20, end: 29 },
    ];
    saved.transcript.text = saved.transcript.segments.map((row: { text: string }) => row.text).join('\n');
    writeFileSync(file, JSON.stringify(saved));
    jira.rows.splice(0, 1, card(21));
    await fetchManual();
    await ok(api.startAnalysis({ ...key, formVersion: (await ok(api.previewAnalysis(key))).formVersion }));
    const full = await plugins.route('issue-insights', 'observations', mid) as any;
    assert.equal(full.groups.length, 2);
    const dir = join(app.root, 'plugins/jira-analytics');
    const policy = join(dir, readdirSync(dir).find(x => x.startsWith('state-'))!);
    writeFileSync(policy, JSON.stringify({ ...JSON.parse(readFileSync(policy, 'utf8')), denied: ['21'], revision: 'partial' }));
    const calls = jira.calls.length;
    const view = await plugins.route('issue-insights', 'observations', mid) as Record<string, unknown>;
    assert.equal(view.limited, true);
    const form = { provider: 'openai', model: 'gpt-4.1', effort: 'default', force: true };
    const preview = await plugins.route('issue-insights', 'preview', mid, 'POST', async () => form) as any;
    await assert.rejects(plugins.route('issue-insights', 'start', mid, 'POST', async () => ({
        ...form, formVersion: preview.formVersion,
    })), /issues from the saved result/);
    const partial = await plugins.route('issue-insights', 'status', mid) as any;
    assert.equal(partial.saved.counts, undefined);
    assert.equal(partial.latest, 'succeeded');
    assert.deepEqual(view.groups, [{
        issue: { key: 'PIM-1234', title: 'Synthetic 1234', url: 'https://fixture.atlassian.net/browse/PIM-1234' },
        observations: [{ kind: 'decision', body: 'Keep the earlier option.', certainty: 'reported', atMs: 5000,
            evidence: [{ quote: 'PIM-1234 can keep the earlier option.', atMs: 5000 }] }],
    }]);
    assert.doesNotMatch(JSON.stringify(view), /PIM-21|Restricted fixture|restricted fixture|Импорт карточек/);
    assert.deepEqual(await api.getMeetingResult(key), { ok: false, code: 'denied' });
    assert.deepEqual(await api.getIssueHistory({ access, signal, issueId: '21' }), { ok: false, code: 'denied' });
    assert.equal(requests.length, 1);
    assert.equal(jira.calls.length, calls);
});

sqliteTest('MC-4324 on a clean audio-only Daily survives restart, token rotation and optional Analytics', async t => {
    const files = await setup(t, JSON.stringify({ observations: [{
        issue: 'i1', kind: 'decision', text: 'Keep the earlier option.', match: 'explicit', segments: [0], certainty: 'reported',
    }] }));
    const { mid, plugins, jira, services, project, connection, requests } = files;
    const file = join(files.dirs[0], 'transcription.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const quote = 'MC-4324 can keep the earlier option.';
    saved.transcript.text = saved.transcript.segments[0].text = quote;
    writeFileSync(file, JSON.stringify(saved));
    let status = 200;
    jira.override = ({ path }) => path === 'issue/MC-4324' ? status === 200 ? Response.json({
        id: '99001', key: 'MC-4324', fields: { project: { id: '27' }, summary: 'Import options' },
    }) : new Response(null, { status }) : path === 'project/MC' ? Response.json({ id: '27', key: 'MC', name: 'MC' }) : undefined;
    const oldForm = (await plugins.route('jira', 'issue-sources', mid) as any).sources[0].formVersion;
    const link = await plugins.route('jira', 'project-link', '', 'GET', async () => ({ projectId: project })) as any;
    await plugins.route('jira', 'project-link', '', 'PUT', async () => ({ projectId: project, key: 'MC', revision: link.project.revision }));
    const priorCalls = jira.calls.length;
    await assert.rejects(plugins.route('jira', 'issue-sources', mid, 'POST', async () => ({
        source: 'transcript', formVersion: oldForm,
    })), { status: 409 });
    assert.equal(jira.calls.length, priorCalls);
    await plugins.setEnabled('issue-insights', true);
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    let current = plugins;
    async function fetchCard() {
        const { sources } = await current.route('jira', 'issue-sources', mid) as any;
        await current.route('jira', 'issue-sources', mid, 'POST', async () => ({
            source: 'transcript', formVersion: sources.find((s: any) => s.id === 'transcript').formVersion,
        }));
    }
    const route = (path: string, input?: object) => current.route('issue-insights', path, mid,
        input ? 'POST' : 'GET', async () => input) as Promise<any>;
    const form = { provider: 'openai', model: 'gpt-4.1', effort: 'default', force: false };
    assert.equal((await route('preview', form)).state, 'no-candidates');
    await fetchCard();
    const { formVersion } = await route('preview', form);
    await route('start', { ...form, formVersion });
    for (let i = 0; i < 100 && (await route('status')).latest === 'running'; i++) await delay(10);
    async function visible() {
        const calls = jira.calls.length;
        const state = await route('status');
        assert.equal(state.saved.counts.observations, 1);
        const view = await route('observations');
        assert.equal(view.viewVersion, state.viewVersion);
        assert.equal(view.groups[0].issue.key, 'MC-4324');
        assert.equal(view.groups[0].observations[0].evidence[0].quote, quote);
        assert.equal(jira.calls.length, calls);
        assert.equal(requests.length, 1);
    }
    await visible();
    const local = await ok(files.api.meetingAccess(project, mid, signal));
    assert.deepEqual(await files.api.getIssueHistory({ access: local, signal, issueId: '99001' }), { ok: false, code: 'denied' });
    assert.equal((await files.api.getMeetingResult({ access: local, mid, signal })).ok, false);
    assert.equal((await files.api.getMeetingObservations({ access: local, mid: files.mids[1], signal })).ok, false);
    assert.equal((await files.api.extractContext({ access: local, mid: files.mids[1], signal })).ok, false);
    files.controller.setProject(mid, files.other);
    await assert.rejects(route('observations'));
    files.controller.setProject(mid, project);
    await visible();
    assert.ok(!readdirSync(join(files.root, 'plugins')).includes('jira-analytics'));
    services.ai.remove('openai');
    await services.close();
    const reopened = files.start();
    t.after(() => reopened.services.close());
    await reopened.services.ready;
    current = reopened.plugins;
    assert.deepEqual((await route('status')).options, []);
    await visible();
    status = 503;
    await fetchCard();
    await visible();
    status = 403;
    await fetchCard();
    assert.deepEqual((await route('observations')).groups, []);
    status = 200;
    await fetchCard();
    await visible();
    connection.save({ ...jira.connection, apiToken: 'rotated-fixture' });
    assert.deepEqual((await route('observations')).groups, []);
    await fetchCard();
    await visible();
    connection.save({ ...jira.connection, email: 'other@example.com' });
    assert.equal((await route('status')).saved, null);
    connection.save({ ...jira.connection, baseUrl: 'https://other.atlassian.net' });
    await assert.rejects(route('observations'));
    connection.save(jira.connection);
    await fetchCard();
    jira.override = ({ path }) => path.startsWith('project/') && !path.endsWith('/statuses')
        ? Response.json({ id: '27', key: 'MC', name: 'MC' }) : undefined;
    const access = await provision(reopened, project, '');
    await visible();
    assert.equal((await reopened.api.getIssueHistory({ access, signal, issueId: '99001' })).ok, false);
    await current.setEnabled('jira-analytics', false);
    await visible();
    const db = new (require('node:sqlite').DatabaseSync)(files.file, { readOnly: true });
    try {
        for (const table of ['scope', 'result', 'attempt', 'evidence'])
            assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 1);
    } finally { db.close(); }
});

sqliteTest('a linked audio Daily can use only delivery candidates and rerun without Analytics', async t => {
    const app = await setup(t, JSON.stringify({ observations: [{
        issue: 'i1', kind: 'blocker', text: 'Тестирование ждёт файлов.', match: 'semantic',
        segments: [0], certainty: 'reported',
    }] }));
    const { api, mid, project, dirs, services, plugins, jira, fetchManual, requests } = app;
    await plugins.setEnabled('issue-insights', true);
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-ai-secret' });
    const file = join(dirs[0], 'transcription.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.transcript.text = saved.transcript.segments[0].text = speech;
    writeFileSync(file, JSON.stringify(saved));
    jira.rows.splice(0, 1, card(21));
    await fetchManual();
    const key = { access: await ok(api.meetingAccess(project, mid, signal)), mid, signal };
    const calls = jira.calls.length;
    for (const force of [false, true]) {
        const { formVersion } = await ok(api.previewAnalysis({ ...key, force }));
        if (!force) await plugins.setEnabled('jira-analytics', true);
        else await plugins.setEnabled('jira-analytics', false);
        const result = await ok(api.startAnalysis({ ...key, formVersion, force }));
        assert.equal(result.action, force ? 'replaced' : 'inserted');
        const view = await ok(api.getMeetingObservations(key));
        assert.equal(view.groups[0].issueId, '21');
        assert.equal(view.groups[0].observations[0].evidence[0].quote, speech);
    }
    assert.equal(requests.length, 2);
    assert.equal(jira.calls.length, calls);
    jira.override = () => new Response(null, { status: 403 });
    await assert.rejects(fetchManual());
    const hidden = await plugins.route('issue-insights', 'observations', mid) as any;
    assert.equal(hidden.limited, true);
    assert.deepEqual(hidden.groups, []);
});

test('card checks retain previous denials on timeout, restart and interrupted writes', t => {
    const storage = new ScopedStore(temp(t));
    const target = { connectionId: 'fixture', projectId: '27' };
    const prior = { 'PIM-21': '33' };
    const cards = jiraCardAccess(storage);
    const fail = cards.begin(target, ['PIM-21'], prior);
    assert.throws(() => cards.begin(target, ['PIM-22'], { 'PIM-22': '33' }));
    fail({}, new Set(['PIM-21']));
    const restarted = jiraCardAccess(storage);
    restarted.begin(target, ['PIM-21'], prior)({}, new Set());
    assert.deepEqual(restarted.read(target), new Set(['PIM-21', '33']));
    assert.equal(restarted.read({ ...target, projectId: '28' }).size, 0);
    restarted.begin(target, ['PIM-21'], prior)(prior, new Set());
    assert.equal(restarted.read(target).size, 0);
    restarted.begin(target, ['PIM-21'], prior);
    assert.deepEqual(jiraCardAccess(storage).read(target), new Set(['PIM-21', '33']));
});
