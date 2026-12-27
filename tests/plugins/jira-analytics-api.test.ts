import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../support/controller';
import { createBuiltInPlugins } from '../../src/plugins';
import { createApp } from '../../src/server/app';
import { composeServices } from '../../src/server/composition';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { buildSample } from '../../src/plugins/jira-analytics/frontend/sample.js';
import { fixture, issue, range, day } from './jira-analytics-fixtures';

const name = 'jira-analytics';
const dates = { start: new Date(range.startMs).toISOString(), end: new Date(range.endMs).toISOString() };
const query = (route: string, args: Record<string, string>) => route + '?' + new URLSearchParams(args);
async function environment(t: TestContext, jira = fixture()) {
    const root = mkdtempSync(join(tmpdir(), 'ma-analytics-api-'));
    const controller = new Controller(root, () => assert.fail('Unexpected recording'));
    const project = controller.projects.create('Delivery');
    const other = controller.projects.create('Planning');
    const services = composeServices(controller, { jiraFetch: jira.jiraFetch });
    const server = createApp(controller, { publicDir: 'public', password: 'fixture', services });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await services.close();
        rmSync(root, { force: true, recursive: true });
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const prefix = '/api/projects/' + project.id + '/plugins/' + name + '/';
    const connection = jiraConnection(root);
    async function request(path: string, method = 'GET', body?: unknown, code = 200, headers = {}) {
        const response = await fetch(origin + (path.startsWith('/') ? path : prefix + path), {
            method, body: JSON.stringify(body), headers: { Authorization: 'Basic ' + Buffer.from('assistant:fixture').toString('base64'),
                'Content-Type': 'application/json', ...headers },
        });
        const text = await response.text();
        assert.doesNotMatch(text, /apiToken|test-secret|synthetic@example|Basic |Authorization|credentialTag|connectionId|changeHistories|private-error/i);
        assert.equal(response.status, code, path + ' ' + text.slice(0, 300));
        return JSON.parse(text);
    }
    const toggle = (enabled: boolean, plugin = name) => request('/api/plugins/' + plugin + '/enabled', 'PUT', { enabled });
    const state = () => request('state');
    async function preview(selection: Record<string, string>) {
        const form = await request(query('form', selection));
        assert.equal(form.destination.site, jira.connection.baseUrl);
        assert.equal(form.destination.project.key, 'EX');
        return { ...selection, formVersion: form.formVersion };
    }
    async function wait(runId: string, status = 'succeeded') {
        for (let i = 0; i < 300; i++) {
            const progress = await request('progress?runId=' + runId);
            if (progress.status !== 'running') {
                assert.equal(progress.status, status, JSON.stringify(progress));
                return progress;
            }
            await delay(15);
        }
        assert.fail('Job did not finish');
    }
    async function sync() {
        const { bindingRevision, prefsRevision, catalogRevision } = await state();
        return preview({ action: 'sync', ...dates, bindingRevision, prefsRevision, catalogRevision });
    }
    async function setup(linked = false) {
        const input = await preview(linked ? { action: 'discover' } : { action: 'discover', key: 'EX' });
        const start = jira.calls.length;
        const job = await request('discover', 'POST', input);
        assert.equal(job.status, 'running');
        const { resultRevision } = await wait(job.runId);
        assert.equal(jira.calls.length, start + 5);
        const s = await state();
        const draft = await request('catalog?revision=' + s.catalogRevision);
        assert.equal(draft.draftRevision, resultRevision);
        assert.deepEqual(draft.defaults.completionIds, ['8']);
        assert.equal(draft.defaults.cycleIds.length, 6);
        const body = { draftRevision: resultRevision, expectedBindingRevision: s.bindingRevision, confirmedProjectId: '27' };
        await request('binding', 'PUT', { ...body, confirmedProjectId: '28' }, 409);
        await request('binding', 'PUT', body);
        await request('binding', 'PUT', body, 409);
        assert.equal((await state()).binding.source, linked ? 'linked' : 'analytics');
        assert.equal(jira.calls.length, start + 5);
    }
    async function enabled() {
        connection.save(jira.connection);
        await toggle(true);
    assert.deepEqual((await request('/api/plugins/' + name)).uiContributions, [{ type: 'project-tab', id: 'analytics', title: 'Analytics' }]);
    }
    const points = (s: any) => ({ ...dates, snapshotRevision: s.snapshotRevision, criteriaRevision: s.criteriaRevision });
    return { enabled, setup, sync, points, request, wait, toggle, jira, connection, state, root, prefix, origin, project, other };
}

test('Analytics manifest, gate, HTTP guards and shared Jira link with independent toggles', async t => {
    const { request, toggle, state, jira, origin, prefix, connection, project, setup } = await environment(t);
    const plugin = await request('/api/plugins/' + name);
    assert.equal(plugin.enabled, false);
    assert.deepEqual(plugin.capabilities, ['jira:read-project']);
    assert.deepEqual(plugin.uiContributions, []);
    assert.equal((await fetch(origin + prefix + 'state')).status, 401);
    await request('state', 'GET', undefined, 409);
    await toggle(true);
    assert.equal((await state()).configured, false);
    await request('form?action=discover&key=EX', 'GET', undefined, 409);
    await request('state?projectId=x', 'GET', undefined, 400);
    await request('catalog?revision=a&revision=b', 'GET', undefined, 400);
    await request('catalog?jql=x', 'GET', undefined, 400);
    await request('sync', 'POST', { projectId: 'x' }, 400);
    await request('sync', 'POST', { action: 'sync', jql: 'x' }, 409);
    await request('sync', 'POST', {}, 403, { Origin: 'https://other.invalid' });
    await request('sync', 'POST', {}, 415, { 'Content-Type': 'text/plain' });
    await request('sync', 'POST', { x: 'x'.repeat(17000) }, 413);
    await request('state', 'POST', {}, 405);
    await request(prefix.replace(project.id, 'missing') + 'state', 'GET', undefined, 404);
    await request('/api/plugins/jira-analytics/state', 'GET', undefined, 404);
    connection.save(jira.connection);
    await toggle(true, 'jira');
    const link = '/api/projects/' + project.id + '/jira';
    assert.equal(jira.calls.length, 0);
    const saved = await request(link, 'PUT', { key: 'EX' });
    assert.equal((await state()).linkedProject.revision, saved.project.revision);
    await toggle(false, 'jira');
    await request(link, 'GET', undefined, 409);
    await setup(true);
    await toggle(false);
    await toggle(true, 'jira');
    assert.deepEqual(await request(link), saved);
    assert.equal(jira.calls.length, 6);
});

test('scoped drafts, full multi-page KPIs, exact views, detail, coverage and stale revisions', async t => {
    const rows = Array.from({ length: 501 }, (_, i) => issue(i + 1, i + 1));
    const { enabled, setup, request, state, sync, wait, points, jira, project, other, prefix, toggle } =
        await environment(t, fixture(rows));
    await enabled();
    await setup();
    const before = await sync();
    const s = await state();
    const edit = { expectedRevision: s.prefsRevision, catalogRevision: s.catalogRevision, patch: { cycleIds: ['101'] } };
    await request('preferences', 'PUT', { ...edit, patch: { completionIds: ['999'] } }, 409);
    await request('preferences', 'PUT', { ...edit, patch: { period: { preset: 'custom', startDate: '2026-02-31', endDate: '2026-03-01' } } }, 409);
    await request('preferences', 'PUT', edit);
    await request('preferences', 'PUT', edit, 409);
    await request('sync', 'POST', before, 409);
    const input = await sync();
    await request('sync', 'POST', { ...input, formVersion: undefined }, 409);
    await request('sync', 'POST', { ...input, end: new Date(range.endMs + day).toISOString() }, 409);
    assert.equal(jira.calls.length, 5);
    const first = await wait((await request('sync', 'POST', input)).runId);
    assert.equal(first.scanned, 501);
    const saved = await state();
    assert.equal(saved.snapshotRevision, first.resultRevision);
    const count = jira.calls.length;
    const params = points(saved);
    const a = await request(query('points', params));
    assert.equal(a.items.length, 500);
    assert.doesNotMatch(JSON.stringify(a), /summary|Synthetic|transitions|historyId/);
    const next = { ...params, cursor: String(a.nextCursor), criteriaRevision: a.criteriaRevision };
    const b = await request(query('points', next));
    assert.equal(b.items.length, 1);
    const sample = buildSample([...a.items, ...b.items].map(([issueId, completionMs, cycleMs, typeId, priorityId, resolutionId]) =>
        ({ issueId, completionMs, cycleMs, typeId, priorityId, resolutionId })), range, a.settings.filters, []);
    assert.deepEqual(sample.kpis, { completedIssues: 501, medianMs: 251 * day, p85Ms: 426 * day, p95Ms: 476 * day });
    const card = { issueId: '501', view: 'card', snapshotRevision: saved.snapshotRevision, criteriaRevision: a.criteriaRevision };
    const result = await request(query('issue', card));
    assert.equal(result.totalMs, 501 * day);
    assert.equal(result.intervals, undefined);
    const detail = await request(query('issue', { ...card, view: 'detail' }));
    assert.equal(detail.intervals.length, 2);
    assert.equal(detail.url, 'https://fixture.atlassian.net/browse/EX-501');
    await request('preferences', 'PUT', { expectedRevision: saved.prefsRevision, catalogRevision: saved.catalogRevision,
        patch: { visiblePercentiles: [95] } });
    const displayed = await request(query('issue', card));
    assert.deepEqual(displayed, result, 'Display preferences keep the rendered points token valid for issue reads');
    await request(query('issue', { ...card, issueId: '888' }), 'GET', undefined, 409);
    await request(query('points', { ...next, end: new Date(range.endMs - day).toISOString() }), 'GET', undefined, 409);
    await request(query('points', { ...next, snapshotRevision: 'stale' }), 'GET', undefined, 409);
    await request(prefix.replace(project.id, other.id) + query('issue', card), 'GET', undefined, 409);
    const outside = await request(query('points', { ...params, start: new Date(range.startMs - day).toISOString() }));
    assert.equal(outside.coverage.state, 'as-of');
    assert.deepEqual(outside.coverage.effectiveRange, range);
    assert.deepEqual(outside.items, a.items);
    await toggle(true, 'jira');
    assert.equal((await request('/api/projects/' + project.id + '/jira')).project, null);
    await request('sync', 'POST', input, 409);
    assert.equal(jira.calls.length, count);
    await wait((await request('sync', 'POST', await sync())).runId);
    assert.equal(jira.calls.length, count * 2 - 5);
    await request(query('points', next), 'GET', undefined, 409);
    await request(query('issue', card), 'GET', undefined, 409);
});

test('running job, disable, stale form, credential rotation and revoked access hide old views', async t => {
    const { enabled, setup, request, state, sync, wait, points, jira, connection, toggle } = await environment(t);
    await enabled();
    await setup();
    await wait((await request('sync', 'POST', await sync())).runId);
    const saved = await state();
    const selection = await sync();
    const blocked = Promise.withResolvers<AbortSignal>();
    jira.override = async ({ signal }) => {
        blocked.resolve(signal);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return Response.json({ error: 'private-error' }, { status: 500 });
    };
    const job = await request('sync', 'POST', selection);
    const signal = await blocked.promise;
    assert.equal((await state()).attempt.runId, job.runId);
    await request('sync', 'POST', selection, 409);
    await toggle(false);
    assert.ok(signal.aborted);
    await toggle(true);
    const calls = jira.calls.length;
    assert.equal((await state()).snapshotRevision, saved.snapshotRevision);
    await request('sync', 'POST', selection, 409);
    const preRotation = await sync();
    connection.save({ ...jira.connection, apiToken: 'rotated-secret' });
    await request('sync', 'POST', preRotation, 409);
    await request(query('points', points(saved)), 'GET', undefined, 409);
    assert.equal((await state()).snapshotRevision, undefined);
    assert.equal(jira.calls.length, calls);
    jira.override = undefined;
    await wait((await request('sync', 'POST', await sync())).runId);
    jira.override = () => Response.json({ message: 'private-error' }, { status: 403 });
    assert.equal((await wait((await request('sync', 'POST', await sync())).runId, 'failed')).errorCode, 'access');
    assert.equal((await state()).accessState, 'restricted');
    connection.save({ ...jira.connection, baseUrl: 'https://another.atlassian.net' });
    assert.equal((await state()).binding, undefined);
});

test('a damaged snapshot can be explicitly replaced without losing preferences', async t => {
    const { enabled, setup, request, state, sync, wait, root } = await environment(t);
    await enabled();
    await setup();
    await wait((await request('sync', 'POST', await sync())).runId);
    const saved = await state();
    const directory = join(root, 'plugins', name);
    writeFileSync(join(directory, readdirSync(directory).find(file => file.startsWith('snapshot-'))!), '{');
    assert.equal((await state()).accessState, 'corrupt');
    await wait((await request('sync', 'POST', await sync())).runId);
    const current = await state();
    assert.equal(current.prefsRevision, saved.prefsRevision);
    assert.equal(current.accessState, 'available');
});

test('a later shared link requires explicit confirmation, preserving the independent ID and the Jira Cloud link', async t => {
    const { enabled, setup, request, state, sync, wait, jira, project, toggle } = await environment(t);
    await enabled();
    await setup();
    const old = await sync();
    await toggle(true, 'jira');
    const link = '/api/projects/' + project.id + '/jira';
    jira.override = ({ path }) => path === 'project/NEW'
        ? Response.json({ id: '32', name: 'New project', key: 'NEW' }) : undefined;
    const shared = await request(link, 'PUT', { key: 'NEW' });
    const conflict = await state();
    assert.equal(conflict.needsConfirmation, true);
    assert.equal(conflict.linkedProject.id, '32');
    assert.equal(conflict.binding.id, '27');
    await request('sync', 'POST', old, 409);
    const form = await request('form?action=discover&key=EX');
    assert.equal(form.destination.project.id, '27');
    const body = { action: 'discover', key: 'EX', formVersion: form.formVersion };
    const job = await request('discover', 'POST', body);
    await wait(job.runId);
    await request('discover', 'POST', body, 409);
    const { draftRevision } = await state();
    await request('binding', 'PUT', { draftRevision, expectedBindingRevision: conflict.bindingRevision, confirmedProjectId: '27' });
    await wait((await request('sync', 'POST', await sync())).runId);
    assert.equal((await state()).binding.id, '27');
    assert.deepEqual(await request(link), shared);
    assert.ok(jira.calls.at(-1)?.path === 'issue/bulkfetch');
});

test('catalog and history pages are bounded, masks checked, empty settings retained and stale criteria rejected', async t => {
    const count = 510;
    const stages = Array.from({ length: count }, () => '101');
    const jira = fixture([issue(1, 0, range.startMs + day, 1, [...stages, '8'], stages.map(() => 1000))]);
    const options = jira.groups[0].statuses;
    for (let i = 0; i < count; i++) options.push({ ...options[0], id: String(1000 + i), name: 'Stage ' + i });
    const { enabled, setup, request, state, sync, wait, points } = await environment(t, jira);
    await enabled();
    await setup();
    const s = await state();
    const catalog = 'catalog?revision=' + s.catalogRevision;
    const page = await request(catalog);
    assert.equal(page.nextCursor, 500);
    assert.equal((await request(catalog + '&cursor=500')).items.length, 19);
    const patch = { expectedRevision: s.prefsRevision, catalogRevision: s.catalogRevision };
    await request('preferences', 'PUT', { ...patch, patch: { cycleIds: '101' } }, 409);
    await request('preferences', 'PUT', { ...patch, patch: { cycleIds: '1'.repeat(519) } });
    await wait((await request('sync', 'POST', await sync())).runId);
    const saved = await state();
    const params = points(saved);
    const a = await request(query('points', params));
    const args = { issueId: '1', view: 'detail', snapshotRevision: saved.snapshotRevision, criteriaRevision: a.criteriaRevision };
    const detail = await request(query('issue', args));
    assert.equal(detail.intervals.length, 500);
    assert.equal((await request(query('issue', { ...args, cursor: String(detail.nextCursor) }))).intervals.length, 11);
    const calls = jira.calls.length;
    await request('preferences', 'PUT', { expectedRevision: saved.prefsRevision, catalogRevision: saved.catalogRevision,
        patch: { completionIds: [], cycleIds: [] } });
    await request(query('points', params), 'GET', undefined, 409);
    await request(query('issue', args), 'GET', undefined, 409);
    assert.deepEqual((await state()).prefs.completionIds, []);
    assert.equal(jira.calls.length, calls);
});

test('empty verified periods, partial coverage and the next unchecked calendar day are distinct', async t => {
    const { enabled, setup, request, wait, sync, state, points, jira } = await environment(t, fixture([]));
    await enabled();
    await setup();
    const midnight = (Math.floor(Date.now() / day) + 1) * day;
    const run = await sync();
    const selection = { ...run, end: new Date(midnight + day).toISOString() };
    const form = await request(query('form', { action: selection.action, start: selection.start, end: selection.end,
        bindingRevision: selection.bindingRevision, prefsRevision: selection.prefsRevision, catalogRevision: selection.catalogRevision }));
    await wait((await request('sync', 'POST', { ...selection, formVersion: form.formVersion })).runId);
    const saved = await state();
    const calls = jira.calls.length;
    const read = (start: number, end: number) => request(query('points', { ...points(saved),
        start: new Date(start).toISOString(), end: new Date(end).toISOString() }));
    const empty = await read(range.startMs, range.endMs);
    assert.equal(empty.coverage.state, 'complete');
    assert.deepEqual(empty.items, []);
    const partial = await read(midnight - day, midnight);
    assert.equal(partial.coverage.state, 'as-of');
    assert.deepEqual(partial.coverage.uncheckedTail, { startMs: saved.coverage.checkedAtMs, endMs: midnight });
    assert.deepEqual(partial.items, []);
    for (const boundary of [saved.coverage.checkedAtMs, midnight]) {
        const unchecked = await read(boundary, midnight + day);
        assert.equal(unchecked.coverage.state, 'additional-data-required');
        assert.equal(unchecked.items, undefined);
    }
    assert.equal(jira.calls.length, calls);
});

test('completion status limit applies to masks and forms, and legacy preferences can be corrected', async t => {
    const jira = fixture([issue(1)]);
    const completionIds = Array.from({ length: 1001 }, (_, i) => String(1000 + i));
    jira.groups[0].statuses.push(...completionIds.map(id => ({ ...jira.groups[0].statuses[0], id, name: 'Stage ' + id })));
    const { enabled, setup, request, wait, sync, root, state } = await environment(t, jira);
    await enabled();
    await setup();
    const original = await state();
    const edit = { expectedRevision: original.prefsRevision, catalogRevision: original.catalogRevision };
    const calls = jira.calls.length;
    const invalid = await request('preferences', 'PUT', { ...edit, patch: { completionIds } }, 409);
    assert.match(JSON.stringify(invalid), /at most 1000 completion statuses/);
    const mask = '0'.repeat(7) + '1'.repeat(1001) + '00';
    const invalidMask = await request('preferences', 'PUT', { ...edit, patch: { completionIds: mask } }, 409);
    assert.match(JSON.stringify(invalidMask), /at most 1000 completion statuses/);
    await request('preferences', 'PUT', { ...edit, patch: { completionIds: completionIds.slice(0, -1), cycleIds: ['101'] } });
    assert.equal((await sync()).action, 'sync');
    const folder = join(root, 'plugins/jira-analytics');
    const file = join(folder, readdirSync(folder).find(name => name.startsWith('prefs-'))!);
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...persisted, completionIds }));
    const legacy = await state();
    assert.deepEqual(legacy.prefs.completionIds, completionIds);
    const form = await request(query('form', { action: 'sync', ...dates, bindingRevision: legacy.bindingRevision,
        prefsRevision: legacy.prefsRevision, catalogRevision: legacy.catalogRevision }), 'GET', undefined, 409);
    assert.match(JSON.stringify(form), /at most 1000 completion statuses/);
    await request('preferences', 'PUT', { expectedRevision: legacy.prefsRevision, catalogRevision: legacy.catalogRevision,
        patch: { completionIds: ['8'] } });
    assert.equal(jira.calls.length, calls);
    await wait((await request('sync', 'POST', await sync())).runId);
});

test('registration without infrastructure fails closed on use', async () => {
    const plugin = createBuiltInPlugins().find(p => p.manifest.id === name)!;
    const route = plugin.routes!.find(route => route.path === 'state');
    assert.equal(route?.scope, 'project');
    const signal = new AbortController().signal;
    await assert.rejects(async () => route.handle({} as never, 'local', signal), /Jira Analytics is unavailable/);
});
