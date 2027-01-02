import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { AnalyticsHost } from '../../src/server/jira-analytics-storage';
import { createJiraProjectReader, jiraCredentialTag } from '../../src/server/jira-project-reader';
import { AnalyticsJobs, type JobInput } from '../../src/plugins/jira-analytics/jobs';
import { formatDuration } from '../../src/plugins/jira-analytics/cycle-time';
import { buildSample } from '../../src/plugins/jira-analytics/frontend/sample.js';
import { fixture, issue, project, day, range, now, working } from './jira-analytics-fixtures';

test('batch verification separates moved, omitted and errored IDs without revealing foreign fields', async () => {
    const jira = fixture([issue(1), issue(2), issue(3), issue(4)]);
    const reader = createJiraProjectReader(jira);
    const selection = { source: 'linked', id: project.id, revision: 'v1' } as const;
    const preview = reader.prepare('local', selection);
    const session = reader.open('local', selection, preview.formVersion);
    const signal = new AbortController().signal;
    await session.project(signal);
    jira.rows[1].fields.project.id = '999';
    jira.rows[1].fields.summary = 'foreign text';
    jira.override = ({ path }) => path === 'issue/bulkfetch' ? Response.json({
        issues: jira.rows.slice(0, 2), issueErrors: [{ id: '4', errorMessage: 'private' }],
    }) : new Response(null, { status: 404 });
    const batch = await session.issuesBatch(['1','2','3','4'], signal, 'access');
    assert.deepEqual(batch.issues.map(i => i.id), ['1']);
    assert.deepEqual(batch.unresolved, [{ id: '2', reason: 'moved' }, { id: '4', reason: 'issue-error' },
        { id: '3', reason: 'missing' }]);
    assert.doesNotMatch(JSON.stringify(batch), /foreign text|private/);
    const direct = await session.issuesBatch(['3'], signal, 'individual');
    assert.deepEqual(direct.unresolved, [{ id: '3', reason: 'unavailable' }]);
    await assert.rejects(session.statusChangesPage({ issueIds: ['2'], maxResults: 10 }, signal), { code: 'unverified-issue' });
    assert.doesNotMatch(JSON.stringify([preview, session]), /credentialTag|apiToken/);
});

const load = { action: 'load', range } as const;
const refresh = { action: 'refresh', range } as const;
const discover = { action: 'discover' } as const;
function environment(t: TestContext, jira = fixture()) {
    const root = mkdtempSync(join(tmpdir(), 'sync-'));
    const dir = join(root, 'plugins/jira-analytics');
    const delays: number[] = [];
    let clock = now, activity = 0;
    const time = { now: () => clock, random: () => 0.5,
        sleep: async (ms: number, signal: AbortSignal) => { signal.throwIfAborted(); delays.push(ms); clock += ms; } };
    function start(reserve = 0) {
        const host = new AnalyticsHost(root, reserve);
        const jobs = new AnalyticsJobs({ reader: createJiraProjectReader(jira), credentialTag: jiraCredentialTag,
            open: (...args) => host.open(...args), setup: host.setup.bind(host), time,
            activity: busy => { activity += busy ? 1 : -1; } });
        t.after(async () => { await jobs.shutdown(); await host.shutdown(); });
        return { host, jobs };
    }
    const { host, jobs } = start();
    function run(input: JobInput, id = 'local', signal?: AbortSignal) {
        const form = jobs.prepare(id, input);
        return jobs.start(id, input, form.formVersion, signal);
    }
    async function success(input: JobInput, id = 'local') {
        const result = await run(input, id).done;
        assert.equal(result.status, 'succeeded', JSON.stringify(result));
        return result;
    }
    async function setup(id = 'local') {
        const result = await success(jira.link ? discover : { ...discover, key: 'EX' }, id);
        const draft = jobs.draft(id)!;
        assert.equal(draft.revision, result.resultRevision);
        assert.equal(draft.project.id, '27');
        jobs.confirm(id, draft.revision, '27');
        const scope = jobs.local(id);
        scope.storage.savePreferences({ initialized: true, cycleIds: working, completionIds: ['8','9'],
            panelOpen: false, groups: {}, priorityColors: {} });
        return scope;
    }
    function file() {
        return readFileSync(join(dir, readdirSync(dir).find(n => /^snapshot-.*\.json$/.test(n))!), 'utf8');
    }
    t.after(() => rmSync(root, { force: true, recursive: true }));
    return { jobs, host, start, setup, run, success, jira, file, delays, time, activity: () => activity };
}
type Scope = ReturnType<AnalyticsJobs['local']>;
async function points(scope: Scope, period = range) {
    const state = await scope.query({ kind: 'state' });
    assert.equal(state.status, 'available');
    const result = await scope.query({ kind: 'points', version: state.version, range: period });
    assert.equal(result.status, 'points');
    return result;
}
async function card(scope: Scope, issueId: string) {
    const { version } = await points(scope);
    const result = await scope.query({ kind: 'issue', version, range, issueId });
    assert.equal(result.status, 'issue');
    return result.issue;
}
function edit(scope: Scope, patch: object) {
    const old = scope.storage.preferences()!;
    return scope.storage.savePreferences({ ...old, ...patch }, old.revision);
}

test('REST to worker to filtered sample and Nave details, then a cold restart without Jira', async t => {
    const e = environment(t);
    const scope = await e.setup();
    const result = await e.success(load);
    const count = e.jira.calls.length;
    const data = await points(scope);
    assert.deepEqual(data.items.map(p => p.issueId), ['1','2','3','4','5','6','7']);
    assert.ok(!data.settings!.filters.typeIds.includes('2'));
    const sample = buildSample(data.items, range, { ...data.settings!.filters,
        typeIds: ['1'], excludedResolutionIds: ['2'] }, []);
    assert.deepEqual(sample.sortedCycleMs, [0.25, 1, 2, 9].map(n => n * day));
    assert.deepEqual(sample.percentiles, { 30: day, 50: day, 70: 2 * day, 85: 9 * day, 95: 9 * day, 98: 9 * day });
    const nave = await card(scope, '5');
    assert.equal(formatDuration(nave.point.cycleMs), '49d 11h 57m');
    assert.equal(nave.transitions.items.length, 7);
    assert.equal(nave.url, 'https://fixture.atlassian.net/browse/EX-5');
    edit(scope, { cycleIds: working.slice(1) });
    assert.equal(formatDuration((await card(scope, '5')).point.cycleMs), '28d 9h 33m');
    edit(scope, { cycleIds: ['101','103'] });
    assert.equal(formatDuration((await card(scope, '5')).point.cycleMs), '37d 5h 38m');
    edit(scope, { cycleIds: working });
    assert.doesNotMatch(e.file(), /test-secret-only|synthetic@example/);
    assert.doesNotMatch(JSON.stringify(result), /credentialTag|test-secret-only|synthetic@example/);
    await e.jobs.shutdown();
    await e.host.shutdown();
    const { jobs } = e.start();
    assert.equal(jobs.progress('local'), undefined);
    const reopened = jobs.local('local');
    assert.deepEqual((await points(reopened)).items, data.items);
    assert.deepEqual(await card(reopened, '5'), nave);
    assert.equal(e.jira.calls.length, count);
});

test('each refresh fetches every unchanged history, preserving preferences and skipping subtasks', async t => {
    const e = environment(t);
    const scope = await e.setup();
    const saved = scope.storage.preferences();
    for (const action of [load, refresh, refresh]) {
        e.jira.calls.length = 0;
        await e.success(action);
        assert.deepEqual(e.jira.calls.map(c => c.path), ['project/27', 'issuetype/project', 'project/27/statuses',
            'priority/search', 'resolution/search', 'search/jql', 'changelog/bulkfetch', 'issue/bulkfetch']);
        assert.deepEqual(e.jira.calls[6].body.issueIdsOrKeys, ['1','2','3','4','5','6','7']);
        assert.equal(e.jira.calls[5].body.jql, 'project = 27 AND status IN (8, 9) AND status CHANGED DURING ("2026/06/29", "2026/08/03") ORDER BY id ASC');
        assert.deepEqual(scope.storage.preferences(), saved);
        e.jira.groups[0].statuses[0].name = 'Renamed';
    }
    assert.equal(JSON.parse(e.file()).catalog.statuses.find((s: { id: string }) => s.id === '101').name, 'Renamed');
});

test('unlinked discovery requires an explicit canonical choice, captures observed options and preserves the Jira link', async t => {
    const e = environment(t);
    e.jira.link = undefined;
    e.jira.override = ({ path }) => ['project/27/statuses', 'resolution/search', 'priority/search'].includes(path)
        ? new Response(null, { status: 403 }) : undefined;
    const input = { ...discover, key: 'EX' };
    const result = await e.success(input);
    assert.ok(e.jobs.draft('local')!.catalog.statuses.some(s => s.id === '8' && s.source === 'observed'));
    assert.throws(() => e.jobs.confirm('local', result.resultRevision!, '99'), { code: 'stale' });
    const binding = e.jobs.confirm('local', result.resultRevision!, '27');
    assert.equal(binding.source, 'analytics');
    assert.equal(e.jira.link, undefined);
    const scope = e.jobs.local('local');
    scope.storage.savePreferences({ initialized: true, cycleIds: working, completionIds: ['8'],
        panelOpen: false, groups: {}, priorityColors: {} });
    await e.success(load);
    const { catalog } = JSON.parse(e.file());
    assert.equal(catalog.partial, true);
    assert.equal(catalog.resolutions[0].source, 'observed');
    assert.equal(catalog.statuses.find((s: { id: string }) => s.id === '101').source, 'historical');
    assert.equal((await points(scope)).items.length, 7);
});

test('padded history fallback never caps updated, duplicate pages and missing groups use a single paged GET', async t => {
    const first = issue(1, 100, range.startMs + 9 * day);
    const second = issue(2, 0, undefined, 1, ['101','102','8'], [day, day]);
    const e = environment(t, fixture([first, second]));
    const scope = await e.setup();
    e.jira.override = ({ path, body, params }) => {
        if (path === 'search/jql') {
            if (body.jql.includes('CHANGED')) return new Response(null, { status: 400 });
            if (!body.nextPageToken) return Response.json({ issues: [first], nextPageToken: 'next', isLast: false });
            return Response.json({ issues: [first, second], isLast: true });
        }
        if (path === 'changelog/bulkfetch') return Response.json({
            issueChangeLogs: [{ issueId: '1', changeHistories: first.history }], nextPageToken: body.nextPageToken ? null : 'bulk',
        });
        if (path === 'issue/2/changelog') {
            const startAt = Number(params.get('startAt'));
            return Response.json({ startAt, maxResults: 100, total: 2, values: [second.history[startAt]] });
        }
        if (path === 'priority/search') {
            const startAt = Number(params.get('startAt'));
            return Response.json({ startAt, maxResults: 100, isLast: startAt === 1, values: [{ id: String(startAt + 1), name: 'P' }] });
        }
    };
    await e.success(load);
    assert.deepEqual((await points(scope)).items.map(p => p.cycleDays), [100, 2]);
    assert.equal((await card(scope, '1')).transitions.items.length, 1);
    const searches = e.jira.calls.filter(c => c.path === 'search/jql');
    assert.equal(searches.length, 3);
    assert.equal(searches[1].body.jql, 'project = 27 AND status IN (8, 9) AND updated >= "2026/06/29" ORDER BY id ASC');
    assert.equal(e.jira.calls.filter(c => c.path === 'issue/2/changelog').length, 2);
    assert.ok(!e.jira.calls.some(c => c.path === 'issue/1/changelog'));
    assert.equal(JSON.parse(e.file()).catalog.priorities.length, 3);
});

test('reopen leaves a verified empty selection, re-close sums both visits, ranges and completion sets recalculate', async t => {
    const e = environment(t, fixture([issue(1, 2)]));
    const scope = await e.setup();
    await e.success(load);
    e.jira.rows[0] = issue(1, 0, undefined, 1, ['101','8','101'], [2 * day, day]);
    e.jira.calls.length = 0;
    await e.success(refresh);
    assert.deepEqual((await points(scope)).items, []);
    assert.deepEqual(e.jira.calls.slice(5).map(c => c.path), ['search/jql','issue/bulkfetch']);
    e.jira.rows[0] = issue(1, 0, undefined, 1, ['101','8','9','101','8','9'], [2,4,1,3,0].map(n => n * day));
    e.jira.rows.push(issue(2, 2, range.startMs - day));
    await e.success(refresh);
    const detail = await card(scope, '1');
    assert.equal(detail.reopenCount, 1);
    assert.equal(detail.point.cycleDays, 5);
    assert.equal((await points(scope)).items.length, 1);
    const wide = { ...range, startMs: range.startMs - 5 * day };
    await e.success({ ...refresh, range: wide });
    assert.equal((await points(scope, wide)).items.length, 2);
    edit(scope, { completionIds: ['9'] });
    await e.success(refresh);
    assert.equal((await points(scope)).items.length, 1);
    assert.deepEqual(JSON.parse(e.file()).coverage.statusIds, ['9']);
    const clipped = await points(scope, wide);
    assert.equal(clipped.coverage.state, 'as-of');
    assert.deepEqual(clipped.items.map(item => item.issueId), ['1']);
});

test('a change during history fetch repeats just that history, while persistent version churn cannot publish', async t => {
    const e = environment(t, fixture([issue(1), issue(2)]));
    const scope = await e.setup();
    let changes = 0;
    e.jira.override = ({ path }) => {
        if (path === 'issue/bulkfetch' && !changes++) {
            e.jira.rows[0] = issue(1, 2, range.startMs + 11 * day);
        }
    };
    await e.success(load);
    assert.equal((await card(scope, '1')).point.cycleDays, 2);
    assert.deepEqual(e.jira.calls.filter(c => c.path === 'changelog/bulkfetch').map(c => c.body.issueIdsOrKeys), [['1','2'], ['1']]);
    const before = e.file();
    e.jira.override = ({ path }) => {
        if (path === 'issue/bulkfetch') e.jira.rows[0].fields.summary += '!';
    };
    assert.equal((await e.run(refresh).done).errorCode, 'incomplete');
    assert.equal(e.file(), before);
});

test('only a completed individual check can exclude an inconsistent history, empty groups are valid', async t => {
    const bad = issue(1);
    bad.history[0].items[0].to = '4';
    const empty = issue(2);
    empty.history = [];
    const e = environment(t, fixture([bad, empty, issue(3)]));
    const scope = await e.setup();
    await e.success(load);
    assert.deepEqual((await points(scope)).items.map(p => p.issueId), ['3']);
    assert.deepEqual(JSON.parse(e.file()).coverage.excluded, { 'incomplete-issue-history': 1 });
    assert.equal(e.jira.calls.filter(c => c.path.endsWith('/changelog')).length, 1);
    const before = e.file();
    e.jira.override = ({ path }) => path.endsWith('/changelog')
        ? Response.json({ values: [], startAt: 0, maxResults: 100, total: 2, isLast: false }) : undefined;
    assert.equal((await e.run(refresh).done).status, 'failed');
    assert.equal(e.file(), before);
});

test('a multi-page search allows other event-loop work between already available pages', async t => {
    const e = environment(t, fixture(Array.from({ length: 201 }, (_, i) => issue(i + 1))));
    await e.setup();
    let pages = 0;
    let yielded = false;
    e.jira.override = ({ path }) => {
        if (path !== 'search/jql') return;
        if (pages++ > 0) assert.ok(yielded, 'The previous search page starved the event loop');
        yielded = false;
        setImmediate(() => { yielded = true; });
    };
    await e.success(load);
    assert.equal(pages, 3);
});

test('incomplete pagination, repeating cursors, and contradictory totals cannot publish', async t => {
    const e = environment(t, fixture([issue(1)]));
    await e.setup();
    await e.success(load);
    const before = e.file();
    for (const [endpoint, body] of [
        ['search/jql', { issues: [], isLast: false }],
        ['search/jql', { issues: [], isLast: false, nextPageToken: 'a' }],
        ['changelog/bulkfetch', { issueChangeLogs: [], nextPageToken: 'b' }],
        ['changelog/bulkfetch', { issueChangeLogs: [], isLast: false }],
    ] as const) {
        e.jira.override = ({ path }) => path === endpoint ? Response.json(body) : undefined;
        assert.equal((await e.run(refresh).done).errorCode, 'incomplete', endpoint);
        assert.equal(e.file(), before);
    }
});

test('omissions get direct membership checks, moved and invisible IDs stay blocked after a later failure and restart', async t => {
    const e = environment(t, fixture([issue(1), issue(2), issue(3)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    const old = await points(scope);
    e.jira.rows[0].fields.project.id = '33';
    e.jira.rows.splice(1, 1);
    e.jira.override = ({ path }) => path === 'changelog/bulkfetch' ? new Response(null, { status: 503 }) : undefined;
    assert.equal((await e.run(refresh).done).errorCode, 'network');
    assert.equal(e.file(), before);
    assert.deepEqual(scope.storage.state()!.denied, ['1','2']);
    await assert.rejects(scope.query({ kind: 'issue', version: old.version, issueId: '1', range }), { code: 'stale' });
    assert.deepEqual((await points(scope)).items.map(p => p.issueId), ['3']);
    await assert.rejects(card(scope, '2'), { code: 'restricted' });
    await e.jobs.shutdown();
    await e.host.shutdown();
    const { jobs } = e.start();
    assert.deepEqual((await points(jobs.local('local'))).items.map(p => p.issueId), ['3']);
});

test('missing search hit still eligible by ID, outside-period and subtask departures require no histories', async t => {
    const e = environment(t, fixture([issue(1), issue(2), issue(3)]));
    const scope = await e.setup();
    await e.success(load);
    e.jira.rows[1] = issue(2, 1, range.startMs - day);
    e.jira.rows[2] = issue(3, 1, undefined, 3);
    e.jira.calls.length = 0;
    e.jira.override = ({ path }) => path === 'search/jql' ? Response.json({ isLast: true, issues: [] }) : undefined;
    await e.success(refresh);
    assert.deepEqual(e.jira.calls.filter(c => c.path === 'changelog/bulkfetch').map(c => c.body.issueIdsOrKeys), [['1']]);
    assert.deepEqual((await points(scope)).items.map(p => p.issueId), ['1']);
    assert.deepEqual(scope.storage.state()!.denied, []);
});

test('an unexplained batch omission needs positive individual evidence and a transient issue error is not revocation', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    e.jira.override = ({ path }) => {
        if (path === 'issue/bulkfetch') return Response.json({ issues: [] });
        if (path === 'issue/1') return new Response(null, { status: 503 });
    };
    assert.equal((await e.run(refresh).done).errorCode, 'network');
    assert.deepEqual(scope.storage.state()!.denied, []);
    assert.equal(e.file(), before);
    for (const missing of [false, true]) {
        e.jira.override = ({ path }) => {
            if (path === 'issue/bulkfetch') return Response.json({ issues: [], issueErrors: missing ? [] : [{ id: '1' }] });
            if (path === 'issue/1') return Response.json({});
        };
        assert.equal((await e.run(refresh).done).errorCode, 'incomplete');
        assert.equal(e.file(), before);
        assert.deepEqual(scope.storage.state()!.denied, missing ? ['1'] : []);
    }
    e.jira.override = ({ path }) => path === 'issue/bulkfetch' ? Response.json({ issues: [] }) : undefined;
    await e.success(refresh);
    assert.equal((await points(scope)).items.length, 1);
});

test('project rejection closes the namespace even during settings discovery, only a verified refresh opens it', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    await e.success(load);
    for (const [target, status] of [['project/27', 404], ['priority/search', 401]] as const) {
        e.jira.override = ({ path }) => path === target ? new Response('private', { status }) : undefined;
        assert.equal((await e.run(discover).done).errorCode, 'access');
        await assert.rejects(points(scope), { code: 'restricted' });
        e.jira.override = undefined;
        await e.success(discover);
        await assert.rejects(points(scope), { code: 'restricted' });
        await e.success(refresh);
        assert.equal((await points(scope)).items.length, 1);
    }
});

test('form pins period, local preferences, connection, activation and the shared binding', async t => {
    const e = environment(t);
    const scope = await e.setup();
    e.jira.calls.length = 0;
    const form = e.jobs.prepare('local', load);
    assert.throws(() => e.jobs.start('local', { ...load, range: { ...range, endMs: now } }, form.formVersion), { code: 'stale' });
    edit(scope, { completionIds: ['8'] });
    assert.throws(() => e.jobs.start('local', load, form.formVersion), { code: 'stale' });
    assert.throws(() => e.jobs.start('local', load, ''), { code: 'stale' });
    assert.equal(e.jira.calls.length, 0);
    await e.success(load);
    const before = e.file();
    for (const change of [() => { e.jira.connection.apiToken += 'x'; }, () => { e.jira.link!.revision = 'changed'; }]) {
        e.jira.override = ({ path }) => { if (path === 'changelog/bulkfetch') change(); };
        assert.equal((await e.run(refresh).done).errorCode, 'stale');
        assert.equal(e.file(), before);
    }
    assert.throws(() => e.jobs.local('local'), { code: 'link-changed' });
});

test('settings changed between admission and execution or during transport cannot change the approved request', async t => {
    const e = environment(t);
    const scope = await e.setup();
    const pending = e.run(load);
    edit(scope, { completionIds: ['9'] });
    assert.equal((await pending.done).errorCode, 'stale');
    assert.ok(!e.jira.calls.some(c => c.path === 'search/jql'));
    await e.success(load);
    const saved = e.file();
    e.jira.override = ({ path }) => { if (path === 'search/jql') edit(scope, { completionIds: ['8'] }); };
    assert.equal((await e.run(refresh).done).errorCode, 'stale');
    assert.equal(e.file(), saved);
});

test('retry waits honor 429 and 503, timeouts back off, and a new manual run starts from the beginning', async t => {
    const e = environment(t, fixture([issue(1)]));
    await e.setup();
    let attempt = 0;
    e.jira.override = ({ path }) => {
        if (path !== 'project/27') return;
        attempt++;
        if (attempt === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '49' } });
        if (attempt === 2) return new Response(null, { status: 503, headers: { 'Retry-After': '31' } });
        if (attempt === 3) throw Error('private');
    };
    await e.success(load);
    assert.deepEqual(e.delays, [49000, 31000, 8000]);
    const before = e.file();
    e.jira.override = () => new Response(null, { status: 503 });
    assert.equal((await e.run(refresh).done).requests, 4);
    assert.deepEqual(e.delays.slice(-3), [2000,4000,8000]);
    assert.equal(e.file(), before);
    e.jira.override = undefined;
    e.jira.calls.length = 0;
    await e.success(refresh);
    assert.equal(e.jira.calls[0].path, 'project/27');
    assert.equal(e.jira.calls[5].body.nextPageToken, undefined);
    const timeout = new AbortController();
    const original = AbortSignal.timeout;
    let first = true;
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
        if (!first) return original(ms);
        first = false;
        queueMicrotask(() => timeout.abort());
        return timeout.signal;
    });
    e.jira.override = () => timeout.signal.aborted ? undefined : new Promise(() => {});
    await e.success(refresh);
    assert.equal(e.delays.at(-1), 2000);
});

test('Retry-After beyond the remaining budget blocks both projects without shortening the pause', async t => {
    const e = environment(t);
    await e.setup();
    await e.setup('second');
    e.jira.override = () => new Response(null, { status: 429, headers: { 'Retry-After': '901' } });
    const first = await e.run(load).done;
    assert.equal(first.status, 'failed');
    assert.equal(first.retryAt, now + 901000);
    const second = await e.run(load, 'second').done;
    assert.equal(second.requests, 0);
    assert.equal(second.retryAt, first.retryAt);
    assert.deepEqual(e.delays, []);
});

test('one project lock covers discovery and refresh, accepted work outlives the route, cancellation releases the slot', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    const route = new AbortController();
    const started = Promise.withResolvers<void>();
    e.jira.override = ({ path }) => {
        if (path === 'changelog/bulkfetch') { started.resolve(); return new Promise(() => {}); }
    };
    const first = e.run(refresh, 'local', route.signal);
    route.abort();
    assert.throws(() => e.run(discover), { code: 'busy' });
    await started.promise;
    assert.equal(e.activity(), 1);
    assert.equal(e.jobs.progress('local', first.runId)?.phase, 'Loading status history');
    assert.equal(e.jobs.progress('local')?.total, 1);
    e.jobs.cancel('local', first.runId);
    assert.equal((await first.done).status, 'cancelled');
    assert.equal(scope.storage.state()!.attempt.status, 'cancelled');
    assert.equal(e.activity(), 0);
    assert.equal(e.file(), before);
    assert.equal((await points(scope)).items.length, 1);
    assert.throws(() => e.run(refresh, 'local', route.signal), { code: 'cancelled' });
    e.jira.override = undefined;
    await e.success(refresh);
});

test('cancel, deactivate and shutdown abort rate-limit waits, and prior activations cannot submit old forms', async t => {
    const e = environment(t);
    await e.setup();
    e.jira.override = () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    for (const action of ['cancel','deactivate','shutdown']) {
        const entered = Promise.withResolvers<void>();
        e.time.sleep = (_ms, signal) => new Promise((_, reject) => {
            entered.resolve();
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        const old = e.jobs.prepare('local', discover);
        const run = e.run(discover);
        await entered.promise;
        assert.equal(e.jobs.progress('local')?.retryAt, now + 60_000);
        if (action === 'cancel') e.jobs.cancel('local', run.runId);
        else if (action === 'deactivate') {
            await e.jobs.deactivate();
            e.jobs.enable();
            assert.throws(() => e.jobs.start('local', discover, old.formVersion), { code: 'stale' });
        } else await e.jobs.shutdown();
        assert.equal((await run.done).status, 'cancelled');
    }
    assert.throws(() => e.run(discover), { code: 'cancelled' });
    assert.equal(e.activity(), 0);
});

test('parallel projects share two Jira request slots and one worker', async t => {
    const e = environment(t, fixture([issue(1)]));
    const ids = ['local','second','third'];
    for (const id of ids) await e.setup(id);
    let concurrent = 0, peak = 0;
    e.jira.override = async () => {
        concurrent++;
        peak = Math.max(peak, concurrent);
        await new Promise(resolve => setImmediate(resolve));
        concurrent--;
        return undefined;
    };
    await Promise.all(ids.map(id => e.success(load, id)));
    assert.equal(peak, 2);
    assert.equal(e.activity(), 0);
});

test('late response after disable cannot regrant a revoked ID or unlock its successor', async t => {
    const e = environment(t, fixture([issue(1)]));
    await e.setup();
    await e.success(load);
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    e.jira.override = ({ path }) => {
        if (path === 'issue/bulkfetch') { started.resolve(); return late.promise; }
    };
    const first = e.run(refresh);
    await started.promise;
    await e.jobs.deactivate();
    assert.equal((await first.done).status, 'cancelled');
    e.jobs.enable();
    e.jira.override = ({ path }) => path === 'issue/bulkfetch' ? Response.json({ issues: [] })
        : path === 'issue/1' ? new Response(null, { status: 403 }) : undefined;
    const second = e.run(refresh);
    late.resolve(Response.json({ issues: e.jira.rows }));
    assert.throws(() => e.run(load), { code: 'busy' });
    assert.equal((await second.done).status, 'succeeded');
    const scope = e.jobs.local('local');
    assert.deepEqual(scope.storage.state()!.denied, ['1']);
    assert.equal((await points(scope)).items.length, 0);
});

test('coverage stops at admission even for events fetched later', async t => {
    const e = environment(t, fixture([issue(1, 1, now + 1000)]));
    const scope = await e.setup();
    let retry = true;
    e.jira.override = () => {
        if (retry) { retry = false; return new Response(null, { status: 503 }); }
    };
    const today = { ...range, endMs: now + day };
    await e.success({ ...load, range: today });
    const data = await points(scope, today);
    assert.equal(data.coverage.state, 'as-of');
    assert.deepEqual(data.items, []);
    const snapshot = JSON.parse(e.file());
    assert.equal(snapshot.issues.length, 1);
    assert.equal(snapshot.coverage.checkedAtMs, now);
    assert.equal(snapshot.coverage.fetchedAtMs, now + 2000);
});

for (const n of [500, 2000]) test('bounded requests for ' + n + ' synthetic issues', async t => {
    const e = environment(t, fixture(Array.from({ length: n }, (_, i) => issue(i + 1))));
    await e.setup();
    e.jira.calls.length = 0;
    const result = await e.success(load);
    const count = (path: string) => e.jira.calls.filter(c => c.path === path).length;
    const totals = { projectAndCatalogs: e.jira.calls.filter(c => !c.body.issueIdsOrKeys && !c.body.jql &&
        !c.path.startsWith('issue/')).length, search: count('search/jql'), histories: count('changelog/bulkfetch'),
        individual: e.jira.calls.filter(c => /^issue\/\d/.test(c.path)).length, checks: count('issue/bulkfetch') };
    t.diagnostic(JSON.stringify({ n, ...totals, total: result.requests }));
    assert.deepEqual(totals, { projectAndCatalogs: 5, search: n / 100, histories: n / 100, individual: 0, checks: n / 100 });
    assert.equal(result.processed, n);
    assert.equal(JSON.parse(e.file()).issues.length, n);
});

test('foreign project in search invalidates the previously visible card before the failed refresh ends', async t => {
    const e = environment(t, fixture([issue(1), issue(2)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    e.jira.rows[0].fields.project.id = '999';
    e.jira.override = ({ path }) => path === 'search/jql' ? Response.json({ issues: e.jira.rows, isLast: true }) : undefined;
    assert.equal((await e.run(refresh).done).status, 'failed');
    assert.equal(e.file(), before);
    assert.deepEqual((await points(scope)).items.map(p => p.issueId), ['2']);
});

test('missing optional labels retain IDs and flag a partial catalog', async t => {
    const row = issue(1);
    Reflect.deleteProperty(row.fields.status, 'name');
    row.fields.priority = { id: '39', name: '' };
    Reflect.deleteProperty(row.fields.priority, 'name');
    const e = environment(t, fixture([row]));
    const scope = await e.setup();
    await e.success(load);
    assert.equal((await card(scope, '1')).priority!.id, '39');
    assert.equal(JSON.parse(e.file()).catalog.partial, true);
});

test('pre-rename space failure preserves the previous result, including after a fresh manual attempt', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    const failing = e.start(Number.MAX_SAFE_INTEGER);
    const form = failing.jobs.prepare('local', refresh);
    const result = await failing.jobs.start('local', refresh, form.formVersion).done;
    assert.equal(result.errorCode, 'no-space');
    assert.equal(e.file(), before);
    assert.equal((await points(scope)).items.length, 1);
    await e.success(refresh);
});

test('real serialized snapshot above 64 MiB leaves the old snapshot readable', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    const label = '件'.repeat(255);
    const events = Array.from({ length: 300 }, (_, i) => ({
        id: String(i + 1), created: range.startMs + 10 * day - 299 + i,
        items: [{ fieldId: 'status', from: '101', to: i === 299 ? '8' : '101', fromString: label, toString: label }],
    }));
    e.jira.rows = Array.from({ length: 150 }, (_, i) => issue(i + 1));
    e.jira.override = ({ path, body }) => {
        if (path !== 'changelog/bulkfetch') return;
        const start = Number(body.nextPageToken ?? 0);
        const groups = body.issueIdsOrKeys.slice(start, start + 3).map(issueId => ({ issueId, changeHistories: events }));
        return Response.json({ issueChangeLogs: groups, nextPageToken: start + 3 < body.issueIdsOrKeys.length ? String(start + 3) : null });
    };
    assert.equal((await e.run(refresh).done).errorCode, 'too-large');
    assert.equal(e.file(), before);
    assert.equal((await points(scope)).items.length, 1);
});

test('all pages of a split history are used, a rejected bulk endpoint uses GET, and changed type metadata survives', async t => {
    const row = issue(1, 0, undefined, 1, ['101','102','8'], [day, 2 * day]);
    const e = environment(t, fixture([row, issue(2)]));
    const scope = await e.setup();
    e.jira.override = ({ path, body }) => {
        if (path !== 'changelog/bulkfetch') return;
        if (body.issueIdsOrKeys.length > 1) return new Response(null, { status: 413 });
        if (body.issueIdsOrKeys[0] === '2') return new Response(null, { status: 403 });
        return Response.json({ issueChangeLogs: [{ issueId: '1', changeHistories: [row.history[body.nextPageToken ? 1 : 0]] }],
            nextPageToken: body.nextPageToken ? null : 'more' });
    };
    await e.success(load);
    assert.equal((await card(scope, '1')).point.cycleDays, 3);
    assert.equal((await card(scope, '2')).point.cycleDays, 1);
    assert.deepEqual(e.jira.calls.filter(c => c.path.endsWith('/changelog')).map(c => c.path), ['issue/2/changelog']);
    e.jira.rows[1].fields.issuetype = e.jira.types[3];
    e.jira.rows[1].fields.priority = null;
    e.jira.rows[1].fields.resolution = { id: '2', name: 'Cancelled' };
    await e.success(refresh);
    const changed = (await card(scope, '2')).point;
    assert.equal(changed.priorityId, null);
    assert.equal(changed.typeId, '4');
    assert.equal(changed.resolutionId, '2');
});

test('missing type evidence is reported separately from departure, with no subtask history', async t => {
    const e = environment(t, fixture([issue(1), issue(2, 1, undefined, 3)]));
    const row = e.jira.rows[0];
    Object.assign(row.fields.issuetype, { id: '1001', hierarchyLevel: undefined, subtask: undefined });
    await e.setup();
    await e.success(load);
    assert.equal(e.jira.calls.filter(c => c.path === 'changelog/bulkfetch').length, 0);
    assert.deepEqual(JSON.parse(e.file()).coverage.excluded, { 'unverified-issue-type': 1, departed: 1 });
});

test('a missing catalog hierarchy triggers level-one lookup and a historical completion ID can widen search', async t => {
    const e = environment(t, fixture([issue(1, 1, undefined, 2)]));
    for (const type of [e.jira.groups[1], e.jira.types[1], e.jira.rows[0].fields.issuetype]) Reflect.deleteProperty(type, 'hierarchyLevel');
    const scope = await e.setup();
    e.jira.override = ({ path, body }) => path === 'search/jql' && body.jql.includes('status IN')
        ? Response.json({ issues: [], isLast: true, warningMessages: ['Unknown status'] }) : undefined;
    edit(scope, { completionIds: ['8','9999'] });
    await e.success(load);
    const data = await points(scope);
    assert.equal(data.items.length, 1);
    assert.deepEqual(data.settings!.filters.typeIds.includes('2'), false);
    assert.equal(e.jira.calls.filter(c => c.params.get('level') === '1').length, 2);
    assert.equal(e.jira.calls.filter(c => c.path === 'search/jql').at(-1)?.body.jql,
        'project = 27 AND updated >= "2026/06/29" ORDER BY id ASC');
});

test('a revoked ID cannot leak through a mixed malformed batch or an unauthorised internal query', async t => {
    const e = environment(t, fixture([issue(1), issue(2)]));
    const scope = await e.setup();
    await e.success(load);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    e.jira.override = ({ path }) => {
        if (path === 'issue/bulkfetch') { entered.resolve(); return gate.promise; }
    };
    const pending = e.run(refresh);
    await entered.promise;
    await assert.rejects(scope.query({ kind: 'recheck' }, undefined, pending.runId), { code: 'stale' });
    const moved = issue(1);
    moved.fields.project.id = '33';
    gate.resolve(Response.json({ issues: [moved, { id: '2', fields: { project } }] }));
    assert.equal((await pending.done).status, 'failed');
    assert.deepEqual((await points(scope)).items.map(p => p.issueId), ['2']);
});

test('failed discovery invalidates an old draft, and only the permitted selection reaches setup storage', async t => {
    const e = environment(t);
    assert.throws(() => e.jobs.prepare('local', { ...discover, extra: 'untrusted' } as JobInput), { code: 'invalid-query' });
    assert.throws(() => e.jobs.prepare('local', { ...discover, key: 'OTHER' }), { code: 'link-changed' });
    const first = await e.success(discover);
    e.jira.override = () => new Response(null, { status: 404 });
    assert.equal((await e.run(discover).done).errorCode, 'access');
    assert.equal(e.jobs.draft('local'), undefined);
    assert.throws(() => e.jobs.confirm('local', first.resultRevision!, '27'), { code: 'stale' });
    assert.equal(e.host.setup('local').binding(), undefined);
});

test('project rename updates just the Analytics label for the pinned ID', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    const before = scope.storage.activeBinding();
    e.jira.override = ({ path }) => path === 'project/27' ? Response.json({ ...project, key: 'NEW', name: 'Renamed' }) : undefined;
    await e.success(load);
    const after = scope.storage.activeBinding();
    assert.equal(after.key, 'NEW');
    assert.equal(after.name, 'Renamed');
    assert.equal(after.scopeRevision, before.scopeRevision);
    assert.equal(e.jira.link?.key, 'EX');
    assert.equal((await points(scope)).items.length, 1);
});

test('a later current status cannot mask a regressing issue version', async t => {
    const e = environment(t, fixture([issue(1)]));
    await e.setup();
    await e.success(load);
    const before = e.file();
    e.jira.override = ({ path }) => {
        if (path === 'issue/bulkfetch') {
            const older = issue(1, 0, range.startMs + 9 * day, 1, ['101','102'], [0]);
            return Response.json({ issues: [older] });
        }
    };
    assert.equal((await e.run(refresh).done).errorCode, 'incomplete');
    assert.equal(e.file(), before);
});

test('a project loss after the initial check is confirmed independently of endpoint permissions', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    await e.success(load);
    const before = e.file();
    for (const projectLost of [false, true]) {
        let rejected = false;
        e.jira.override = ({ path }) => {
            if (path === 'issue/bulkfetch') { rejected = true; return new Response(null, { status: 403 }); }
            if (rejected && projectLost && path === 'project/27') return new Response(null, { status: 404 });
        };
        assert.equal((await e.run(refresh).done).errorCode, 'access');
        assert.equal(e.file(), before);
        assert.equal(scope.storage.state()?.restricted, projectLost);
    }
});

test('a changing total on the fallback changelog blocks publication', async t => {
    const e = environment(t, fixture([issue(1)]));
    await e.setup();
    await e.success(load);
    const before = e.file();
    e.jira.override = ({ path, params }) => {
        if (path === 'changelog/bulkfetch') return Response.json({ issueChangeLogs: [] });
        if (path === 'issue/1/changelog') {
            const startAt = Number(params.get('startAt'));
            return Response.json({ startAt, maxResults: 1, total: startAt ? 2 : 3, values: e.jira.rows[0].history });
        }
    };
    assert.equal((await e.run(refresh).done).errorCode, 'incomplete');
    assert.equal(e.file(), before);
});

test('individual history requires unique raw rows across pages and retries from offset zero once', async t => {
    const row = issue(1, 0, undefined, 1, ['101', '999', '101', '8'], [day, 2 * day, 3 * day]);
    const [exit, reenter, done] = row.history;
    const comment = { id: '90', created: done.created, items: [{ fieldId: 'comment' }] };
    const complete = [comment, exit, reenter, done];
    const e = environment(t, fixture([row]));
    const scope = await e.setup();
    let offsets: number[] = [];
    let pass = 0;
    let fault: 'none' | 'recover' | 'status' | 'non-status' = 'none';
    e.jira.override = ({ path, params }) => {
        if (path === 'changelog/bulkfetch') return new Response(null, { status: 405 });
        if (path !== 'issue/1/changelog') return;
        const startAt = Number(params.get('startAt'));
        offsets.push(startAt);
        if (!startAt) pass++;
        let values = complete.slice(startAt, startAt + 2);
        if (fault === 'non-status') {
            values = [comment, exit, reenter, done, comment].slice(startAt, startAt + 2);
            return Response.json({ startAt, maxResults: 2, total: 5, values });
        }
        if (fault === 'status' || fault === 'recover' && pass === 1)
            values = startAt ? [done, comment] : [comment, done];
        return Response.json({ startAt, maxResults: 2, total: 4, values });
    };
    await e.success(load);
    assert.deepEqual(offsets, [0, 2]);
    assert.equal((await card(scope, '1')).point.cycleMs, 4 * day);
    const before = e.file();
    for (fault of ['non-status', 'status'] as const) {
        offsets = [];
        pass = 0;
        const result = await e.run(refresh).done;
        assert.equal(result.errorCode, 'incomplete', JSON.stringify(result));
        assert.deepEqual(offsets, fault === 'non-status' ? [0, 2, 4, 0, 2, 4] : [0, 2, 0, 2]);
        assert.equal(e.file(), before);
        assert.equal((await card(scope, '1')).point.cycleMs, 4 * day);
    }
    fault = 'recover';
    pass = 0;
    offsets = [];
    await e.success(refresh);
    assert.deepEqual(offsets, [0, 2, 0, 2]);
    assert.equal((await card(scope, '1')).point.cycleMs, 4 * day);
});

for (const record of ['state', 'binding'] as const) {
    test('a confirmed refresh stays successful when its ' + record + ' metadata write fails', async t => {
        const e = environment(t, fixture([issue(1)]));
        const scope = await e.setup();
        const old = await e.success(load);
        e.jira.rows.push(issue(2));
        e.jira.override = ({ path }) => path === 'project/27' ? Response.json({ ...project, name: 'Renamed' }) : undefined;
        const write = ScopedStore.prototype.write;
        let injected = false;
        const mock = t.mock.method(ScopedStore.prototype, 'write', function (this: ScopedStore,
            path: string[], value: unknown, durable?: boolean) {
            const saved = value as { attempt?: { status: string }; name?: string };
            if (path.at(-1)?.startsWith(record + '-') &&
                (record === 'state' ? saved.attempt?.status === 'succeeded' : saved.name === 'Renamed')) {
                injected = true;
                throw Error('Injected metadata write failure');
            }
            return write.call(this, path, value, durable);
        });
        const result = await e.run(refresh).done;
        mock.mock.restore();
        assert.equal(injected, true);
        assert.equal(result.status, 'succeeded');
        assert.equal(result.errorCode, undefined);
        assert.equal(result.warningCode, 'metadata-write-failed');
        assert.notEqual(result.resultRevision, old.resultRevision);
        async function verify(local: Scope) {
            const state = await local.query({ kind: 'state' });
            assert.equal(state.status, 'available');
            assert.equal(state.attempt?.status, 'succeeded');
            assert.equal(state.attempt?.runId, result.runId);
            assert.equal(state.version.snapshotRevision, result.resultRevision);
            assert.deepEqual((await points(local)).items.map(item => item.issueId), ['1', '2']);
        }
        await verify(scope);
        const calls = e.jira.calls.length;
        await e.jobs.shutdown();
        await e.host.shutdown();
        await verify(e.start().jobs.local('local'));
        assert.equal(e.jira.calls.length, calls);
    });
}

test('an uncertain publication reports its own outcome even when the new revision is readable', async t => {
    const e = environment(t, fixture([issue(1)]));
    await e.setup();
    const before = await e.success(load);
    const open = e.host.open.bind(e.host);
    t.mock.method(e.host, 'open', (...args: Parameters<AnalyticsHost['open']>) => {
        const scope = open(...args);
        return { ...scope, async replace(...input: Parameters<typeof scope.replace>) {
            const publication = await scope.replace(...input);
            assert.equal(publication.durable, true);
            return { ...publication, durable: false };
        } };
    });
    e.jira.rows.push(issue(2));
    const result = await e.run(refresh).done;
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'durability-uncertain');
    assert.equal(result.warningCode, undefined);
    assert.notEqual(result.resultRevision, before.resultRevision);
    await e.jobs.shutdown();
    await e.host.shutdown();
    const state = await e.start().jobs.local('local').query({ kind: 'state' });
    assert.equal(state.status, 'available');
    assert.equal(state.version.snapshotRevision, result.resultRevision);
    assert.equal(state.attempt?.error, 'durability-uncertain');
});

test('default sample uses confirmed non-Epics and preserves explicit type choices across refreshes', async t => {
    const e = environment(t, fixture([issue(1, 2), issue(2, 20, undefined, 2), issue(3, 10, undefined, 4),
        issue(4, 50, undefined, 3)]));
    for (const type of [...e.jira.groups, ...e.jira.types, ...e.jira.rows.map(row => row.fields.issuetype)]) {
        if (type.id !== '3') Reflect.deleteProperty(type, 'hierarchyLevel');
    }
    const scope = await e.setup();
    async function check(ids: string[], completedIssues: number, median: number | null, tail: number | null) {
        const data = await points(scope);
        assert.deepEqual(data.settings!.filters.typeIds, ids);
        const sample = buildSample(data.items, range, data.settings!.filters, []);
        assert.deepEqual(sample.kpis, { completedIssues, medianMs: median, p85Ms: tail, p95Ms: tail });
        assert.ok(!data.items.some(item => item.typeId === '3'));
    }
    await e.success(load);
    await check(['1', '4'], 2, 2 * day, 10 * day);
    const ordinary = (await card(scope, '1')).type!;
    assert.equal(ordinary.kind, 'standard');
    assert.equal(ordinary.hierarchyLevel, undefined);
    assert.equal((await card(scope, '2')).type!.kind, 'epic');
    edit(scope, { types: { mode: 'defaults', include: ['2'], exclude: ['4'] } });
    await e.success(refresh);
    await check(['1', '2'], 2, 2 * day, 20 * day);
    edit(scope, { types: undefined });
    for (const response of [
        () => new Response(null, { status: 404 }),
        () => Response.json({ values: [e.jira.types[1]], isLast: false }),
        () => Response.json([{ ...e.jira.types[1], scope: { type: 'PROJECT', project: { id: '99' } } }]),
        () => Response.json([{ ...e.jira.types[1], hierarchyLevel: 0 }]),
    ]) {
        e.jira.override = ({ path, params }) => path === 'issuetype/project' && params.has('level') ? response() : undefined;
        await e.success(refresh);
        await check([], 0, null, null);
        assert.equal((await card(scope, '1')).type!.kind, 'epic-unknown');
    }
});

test('a growing and reordered priority directory preserves saved colors by Jira ID', async t => {
    const e = environment(t, fixture([issue(1)]));
    const scope = await e.setup();
    edit(scope, { priorityColors: { '1': '#123456' } });
    const first = [{ id: '1', name: 'Standard' }, { id: '20', name: 'Urgent' }];
    let priorities = first;
    e.jira.override = ({ path }) => path === 'priority/search'
        ? Response.json({ values: priorities, startAt: 0, maxResults: 100, isLast: true, total: priorities.length })
        : undefined;
    await e.success(load);
    const before = JSON.parse(e.file()).catalog.priorityColors;
    assert.equal(before['1'], '#123456');
    assert.ok(before['20']);
    priorities = [{ id: '20', name: 'Renamed' }, { id: '10', name: 'Added' }, first[0]];
    await e.success(refresh);
    const expanded = JSON.parse(e.file()).catalog.priorityColors;
    assert.deepEqual({ ...expanded, '10': undefined }, { ...before, '10': undefined });
    assert.ok(expanded['10'] && expanded['10'] !== expanded['20']);
    priorities = [{ id: '10', name: 'Added' }, first[0]];
    await e.success(refresh);
    priorities = [...priorities, first[1]];
    await e.success(refresh);
    assert.deepEqual(JSON.parse(e.file()).catalog.priorityColors, expanded);
});
