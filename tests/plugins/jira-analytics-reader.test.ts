import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { createJiraProjectReader } from '../../src/server/jira-project-reader';
import { JiraReadError } from '../../src/plugin-sdk';
import { readJiraProjectLinkV1 } from '../../src/plugins/jira';

const site = 'https://fixture.atlassian.net';
const config = { baseUrl: site, email: 'account@example.invalid', apiToken: 'secret-fixture-value' };
const auth = Buffer.from(config.email + ':' + config.apiToken).toString('base64');
const secret = [config.email, config.apiToken, auth, 'private-body'];
const project = { id: '9007199254740993', key: 'ABC', name: 'Example' };
const link = { site, ...project, revision: 'v1' };
const linked = { source: 'linked', id: project.id, revision: link.revision } as const;
const signal = new AbortController().signal;
const offset = { startAt: 0, maxResults: 50 };
const page = { ...offset, total: 1, isLast: true };
const selection = { source: 'key', key: 'ABC' } as const;
const search = { mode: 'changed', start: '2026-07-01', end: '2027-01-01', statusIds: ['11','12'], maxResults: 100 } as const;
function safe(value: unknown) {
    for (const text of secret) assert.ok(!JSON.stringify(value).includes(text));
}
function failure(code: string) {
    return (error: unknown) => {
        assert.ok(error instanceof JiraReadError);
        safe([error, error.message, error.stack]);
        assert.equal(error.code, code);
        return true;
    };
}

function fixture() {
    const calls: { url: string; init: RequestInit }[] = [];
    const state = {
        exists: true, connection: { ...config } as typeof config | undefined, saved: { ...link } as unknown,
        respond: async () => Response.json(project),
    };
    const reader = createJiraProjectReader({
        getConnection: () => state.connection,
        projectExists: id => state.exists && id === 'local',
        readScopedValue: key => {
            assert.equal(key, 'project-local');
            return state.saved;
        },
        jiraFetch: async (url, init) => {
            calls.push({ url: String(url), init: init! });
            return state.respond();
        },
    });
    function open() {
        return reader.open('local', linked, reader.prepare('local', linked).formVersion);
    }
    function respond(value: unknown) { state.respond = async () => Response.json(value); }
    return { reader, state, calls, open, respond };
}

test('disabled Jira needs no lifecycle, routes or meetings to use encrypted settings and a scoped v1 link', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-reader-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const connection = jiraConnection(root);
    const store = new ScopedStore(root);
    let requests = 0;
    const reader = createJiraProjectReader({
        getConnection: connection.get, projectExists: id => id === 'local',
        readScopedValue: key => store.read(['plugins', 'jira', key + '.json']),
        jiraFetch: async () => { requests++; return Response.json(project); },
    });
    assert.equal(reader.describe('local').state, 'unconfigured');
    assert.throws(() => reader.prepare('local', selection), failure('unconfigured'));
    connection.save({ ...config, baseUrl: 'https://FIXTURE.atlassian.net/' });
    assert.equal(reader.describe('local').state, 'unlinked');
    const form = reader.prepare('local', selection);
    const session = reader.open('local', selection, form.formVersion);
    assert.equal(requests, 0);
    assert.deepEqual(await session.project(signal), project);
    store.write(['plugins','jira','project-local.json'], link);
    assert.throws(() => session.assertCurrent(), failure('link-changed'));
    const description = reader.describe('local');
    assert.equal(description.state, 'linked');
    assert.equal(description.connectionId, createHash('sha256').update(JSON.stringify([site, config.email])).digest('hex'));
    assert.deepEqual(description.linkedProject, link);
    safe([form, description, session]);
    writeFileSync(join(root, 'plugins/jira/project-local.json'), '{');
    assert.equal(reader.describe('local').state, 'invalid-link');
    writeFileSync(join(root, 'settings/api-keys.json'), 'private-body');
    assert.throws(() => reader.describe('local'), failure('invalid-connection'));
    assert.equal(requests, 1);
});

test('scoped link rejects unsafe local IDs, malformed saved fields and site conflicts', () => {
    const { state, reader, calls } = fixture();
    assert.throws(() => readJiraProjectLinkV1(() => assert.fail(), '../local'), /local project/);
    for (const patch of [{ id: 1 }, { id: '1'.repeat(33) }, { site: site + '/other' }, { key: 'a/b' },
        { name: 'a'.repeat(256) }, { revision: '' }, { revision: 'a'.repeat(129) }, { projectId: 'other' }]) {
        state.saved = { ...link, ...patch };
        assert.equal(reader.describe('local').state, 'invalid-link');
        assert.throws(() => reader.prepare('local', selection), failure('invalid-link'));
    }
    state.saved = { ...link, site: 'https://other.atlassian.net' };
    assert.equal(reader.describe('local').state, 'site-mismatch');
    assert.throws(() => reader.prepare('local', linked), failure('site-mismatch'));
    state.saved = undefined;
    assert.throws(() => reader.prepare('local', linked), failure('link-changed'));
    assert.throws(() => reader.prepare('local', { ...selection, key: 'ABC/../x' }), failure('invalid-input'));
    state.connection = { ...config, baseUrl: 'https://example.invalid' };
    assert.throws(() => reader.describe('local'), failure('invalid-connection'));
    assert.equal(calls.length, 0);
});

test('preview binds selection, local project, account, token, site and link including revision', async () => {
    for (const [field, value, code] of [
        ['connection', { ...config, email: 'new@example.invalid' }, 'connection-changed'],
        ['connection', { ...config, apiToken: 'rotated' }, 'connection-changed'],
        ['connection', { ...config, baseUrl: 'https://other.atlassian.net' }, 'connection-changed'],
        ['connection', undefined, 'connection-changed'],
        ['saved', { ...link, id: '22' }, 'link-changed'],
        ['saved', { ...link, revision: 'v2' }, 'link-changed'],
        ['saved', undefined, 'link-changed'], ['exists', false, 'project-missing'],
    ] as const) {
        const { reader, state, open, calls } = fixture();
        const form = reader.prepare('local', linked);
        const session = open();
        assert.throws(() => reader.open('local', linked, ''), failure('stale-form'));
        assert.throws(() => reader.open('local', selection, form.formVersion), failure('stale-form'));
        Object.assign(state, { [field]: value });
        assert.throws(() => session.assertCurrent(), failure(code));
        assert.throws(() => reader.open('local', linked, form.formVersion), JiraReadError);
        await assert.rejects(session.project(signal), failure(code));
        assert.equal(calls.length, 0);
        if (field === 'connection' && value?.apiToken === 'rotated') {
            assert.equal(reader.describe('local').connectionId, form.connectionId);
            assert.notEqual(reader.prepare('local', linked).formVersion, form.formVersion);
        }
    }
});

test('session pins canonical project ID, rechecks after transport and never returns connection secrets', async () => {
    const { state, calls, open, respond } = fixture();
    const session = open();
    assert.deepEqual(Object.keys(session).sort(), ['assertCurrent','issueChangesPage','issuesBatch','prioritiesPage',
        'project','resolutionsPage','searchPage','statusChangesPage','statuses','types']);
    await assert.rejects(session.types(signal), failure('project-unverified'));
    respond({ ...project, key: 'NEW', name: secret.slice(0,3).join(' '), lead: 'private-body' });
    const details = await session.project(signal);
    assert.equal(details.key, 'NEW');
    safe(details);
    assert.equal(calls[0].url, site + '/rest/api/3/project/' + project.id);
    respond({ ...project, id: '22' });
    await assert.rejects(session.project(signal), failure('wrong-project'));
    state.respond = async () => {
        state.connection!.apiToken = 'changed';
        return Response.json(project);
    };
    await assert.rejects(open().project(signal), failure('connection-changed'));
});

const type = { id: '3', name: 'Task', subtask: false, hierarchyLevel: 0 };
const category = { id: '3', key: 'done', name: 'Done' };
const status = { id: '11', name: 'Closed', statusCategory: { ...category, id: 3 } };
const priority = { id: '1', name: 'High', statusColor: '#f01234' };
const resolution = { id: '4', name: 'Fixed' };
const issue = {
    id: '77', key: 'ABC-1', fields: {
        project, summary: 'Example', issuetype: type, priority, resolution: null, status,
        created: '2017-01-01T03:00:00.000+0300', updated: '2026-07-02T00:00:00Z',
        description: 'private-body', assignee: config.email,
    },
};
const history = {
    id: 80, created: 1492070429, author: config.email, items: [
        { fieldId: 'description', toString: 'private-body' },
        { fieldId: 'status', fieldtype: 'jira', from: '10', to: '11', fromString: 'Open', toString: 'Done' },
        { field: 'status', fieldtype: 'custom', toString: 'private-body' },
    ],
};
const event = { historyId: '80', itemIndex: 1, atMs: 1492070429000, fromId: '10', toId: '11', fromLabel: 'Open', toLabel: 'Done' };

test('all nine reads use fixed destinations, fields, Basic and separate deadlines, retaining page metadata', async () => {
    const { reader, calls, respond } = fixture();
    const session = reader.open('local', selection, reader.prepare('local', selection).formVersion);
    await session.project(signal);
    respond([type]);
    assert.deepEqual(await session.types(signal), [type]);
    respond([{ ...type, statuses: [status] }]);
    const groups = await session.statuses(signal);
    assert.deepEqual(groups[0].statuses, [{ id: '11', name: 'Closed', category }]);
    assert.equal(groups[0].id, '3');
    respond({ ...page, values: [priority], nextPage: 'https://other.invalid' });
    assert.deepEqual(await session.prioritiesPage(offset, signal), { ...page, values: [priority] });
    respond({ ...page, total: 0, values: [] });
    assert.deepEqual(await session.resolutionsPage(offset, signal), { ...page, total: 0, values: [] });
    respond({ issues: [issue], isLast: false, nextPageToken: 'next', warnings: ['private-body'] });
    const data = await session.searchPage({ ...search, nextPageToken: 'prev' }, signal);
    assert.equal(data.nextPageToken, 'next');
    assert.equal(data.isLast, false);
    assert.equal(data.warningCount, 1);
    assert.deepEqual(data.issues[0], {
        id: '77', key: issue.key, projectId: project.id, summary: 'Example', type, priority, resolution: null,
        status: groups[0].statuses[0], createdMs: 1483228800000, updatedMs: 1782950400000,
    });
    respond({ issues: [{ ...issue, fields: { ...issue.fields, priority: undefined, resolution } }],
        issueErrors: [{ id: '78', errorMessage: 'private-body' }] });
    const batch = await session.issuesBatch(['77','78','79'], signal);
    assert.deepEqual(batch.issueErrors, ['78']);
    assert.equal(Object.hasOwn(batch.issues[0], 'priority'), false);
    assert.deepEqual(batch.issues[0].resolution, resolution);
    const group = { issueId: '77', changeHistories: [history] };
    respond({ issueChangeLogs: [group], nextPageToken: 'second' });
    const changes = await session.statusChangesPage({ issueIds: ['77'], maxResults: 1000 }, signal);
    assert.deepEqual(changes, { issueChangeLogs: [{ issueId: '77', events: [event] }], nextPageToken: 'second' });
    respond({ issueChangeLogs: [{ ...group, changeHistories: [] }] });
    assert.deepEqual(await session.statusChangesPage({ issueIds: ['77'], maxResults: 1000, nextPageToken: 'second' }, signal),
        { issueChangeLogs: [{ issueId: '77', events: [] }] });
    respond({ ...page, values: [{ ...history, created: '2017-04-13T08:00:29.000Z' }] });
    const single = await session.issueChangesPage({ ...offset, issueId: '77' }, signal);
    assert.deepEqual(single, { ...page, historyIds: ['80'], values: [[{ ...event, atMs: Date.parse('2017-04-13T08:00:29.000Z') }]] });
    safe([groups, data, batch, changes, single]);
    const fields = ['project','summary','issuetype','priority','resolution','status','created','updated'];
    const bulk = { issueIdsOrKeys: ['77'], fieldIds: ['status'], maxResults: 1000 };
    assert.deepEqual(calls.map(({ url, init }) => [init.method ?? 'GET', url.slice(site.length + 12), init.body && JSON.parse(String(init.body))]), [
        ['GET','project/ABC',undefined], ['GET','issuetype/project?projectId=' + project.id,undefined],
        ['GET','project/' + project.id + '/statuses',undefined],
        ['GET','priority/search?projectId=' + project.id + '&startAt=0&maxResults=50',undefined],
        ['GET','resolution/search?startAt=0&maxResults=50',undefined],
        ['POST','search/jql',{ fields, jql: 'project = 9007199254740993 AND status IN (11, 12) AND status CHANGED DURING ("2026/07/01", "2027/01/01") ORDER BY id ASC', maxResults: 100, nextPageToken: 'prev' }],
        ['POST','issue/bulkfetch',{ fields, issueIdsOrKeys: ['77','78','79'] }],
        ['POST','changelog/bulkfetch',bulk], ['POST','changelog/bulkfetch',{ ...bulk, nextPageToken: 'second' }],
        ['GET','issue/77/changelog?startAt=0&maxResults=50',undefined],
    ]);
    for (const { url, init } of calls) {
        assert.ok(url.startsWith(site + '/rest/api/3/'));
        assert.equal(init.redirect, 'error');
        assert.equal(new Headers(init.headers).get('authorization'), 'Basic ' + auth);
        if (init.body) assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
    }
    assert.equal(new Set(calls.map(c => c.init.signal)).size, calls.length);
});

test('rejects injection, unsafe IDs, incomplete or malformed responses, preserving empty results', async () => {
    const { open, respond, calls } = fixture();
    const session = open();
    await session.project(signal);
    for (const patch of [{ statusIds: ['1) OR project=2'] }, { start: '2026-02-31' }, { maxResults: 0 },
        { jql: 'project=1' }, { fields: ['description'] }, { headers: {} }, { url: 'https://other.invalid' }])
        await assert.rejects(session.searchPage({ ...search, ...patch }, signal), failure('invalid-input'));
    for (const ids of [[], ['1/../2'], ['1','1'], Array(101).fill('1'), [Number.MAX_SAFE_INTEGER+1]])
        await assert.rejects(session.issuesBatch(ids as string[], signal), failure('invalid-input'));
    assert.equal(calls.length, 1);
    for (const payload of [{}, { issues: [] }, { isLast: false, issues: [] }, { issues: [null], isLast: true },
        { issues: [{ ...issue, id: 9007199254740992 }], isLast: true }, { issues: [{ ...issue, fields: {} }], isLast: true }]) {
        respond(payload);
        await assert.rejects(session.searchPage(search, signal), failure('invalid-response'));
    }
    respond({ isLast: true, issues: [] });
    assert.deepEqual((await session.searchPage({ mode: 'updated', start: search.start, maxResults: 10 }, signal)).issues, []);
    assert.equal(JSON.parse(String(calls.at(-1)!.init.body)).jql, 'project = 9007199254740993 AND updated >= "2026/07/01" ORDER BY id ASC');
    respond({ values: [], startAt: 0, maxResults: 50 });
    await assert.rejects(session.prioritiesPage(offset, signal), failure('invalid-response'));
});

test('only current project issues verified in this session can supply histories', async () => {
    const { open, calls, respond } = fixture();
    const session = open();
    await session.project(signal);
    const single = () => session.issueChangesPage({ ...offset, issueId: '77' }, signal);
    const bulk = () => session.statusChangesPage({ issueIds: ['77'], maxResults: 1 }, signal);
    await assert.rejects(single(), failure('unverified-issue'));
    await assert.rejects(bulk(), failure('unverified-issue'));
    assert.equal(calls.length, 1);
    const moved = { ...issue, fields: { ...issue.fields, project: { id: '99' } } };
    respond({ issues: [moved], isLast: true });
    await assert.rejects(session.searchPage(search, signal), failure('wrong-project'));
    respond({ issues: [issue] });
    await assert.rejects(session.issuesBatch(['99'], signal), failure('invalid-response'));
    await session.issuesBatch(['77'], signal);
    respond({ issueChangeLogs: [{ issueId: '99', changeHistories: [history] }] });
    await assert.rejects(bulk(), failure('invalid-response'));
    respond({ issueChangeLogs: [{ issueId: '77', changeHistories: [{ ...history, created: 12345 }] }] });
    await assert.rejects(bulk(), failure('invalid-response'));
    respond({ issues: [moved] });
    await assert.rejects(session.issuesBatch(['77'], signal), failure('wrong-project'));
    await assert.rejects(single(), failure('unverified-issue'));
});

test('HTTP errors preserve only status and validated Retry-After, without retries or redirects', async () => {
    const { state, open, calls } = fixture();
    for (const status of [302, 400, 401, 403, 404, 429, 500, 503]) {
        state.respond = async () => new Response(secret.join(' '), { status, headers: {
            Location: 'https://other.invalid', 'Retry-After': status === 429 ? '42' : 'private-body',
        } });
        await assert.rejects(open().project(signal), error => {
            failure('http')(error);
            assert.equal((error as JiraReadError).status, status);
            assert.equal((error as JiraReadError).retryAfterMs, status === 429 ? 42000 : undefined);
            return true;
        });
    }
    assert.equal(calls.length, 8);
});

test('bounds responses, masks transport errors and cancels pending requests even with an uncooperative mock', async t => {
    const { open, state, calls } = fixture();
    const session = open();
    await assert.rejects(session.project(AbortSignal.abort('private-body')), failure('aborted'));
    assert.equal(calls.length, 0);
    state.respond = async () => { throw Error('private-body'); };
    await assert.rejects(session.project(signal), failure('network'));
    state.respond = async () => new Response('{');
    await assert.rejects(session.project(signal), failure('invalid-response'));
    state.respond = async () => Response.json({ ...project, extra: 'z'.repeat(4 * 1024 * 1024) });
    await assert.rejects(session.project(signal), failure('response-too-large'));
    state.respond = () => new Promise(() => {});
    const controller = new AbortController();
    const pending = session.project(controller.signal);
    controller.abort('private-body');
    await assert.rejects(pending, failure('aborted'));
    const timer = new AbortController();
    t.mock.method(AbortSignal, 'timeout', (ms: number) => { assert.equal(ms, 15000); return timer.signal; });
    const stalled = session.project(signal);
    timer.abort();
    await assert.rejects(stalled, failure('timeout'));
});

test('explicit Analytics selection pins its ID, key discovery pins the first ID, and null cursors end either API', async () => {
    const { state, reader, calls, respond } = fixture();
    state.saved = undefined;
    const manual = { ...selection, source: 'analytics', id: project.id, revision: 'v1' } as const;
    const form = reader.prepare('local', manual);
    assert.throws(() => reader.open('local', { ...manual, id: '98' }, form.formVersion), failure('stale-form'));
    const session = reader.open('local', manual, form.formVersion);
    await session.project(signal);
    assert.ok(calls[0].url.endsWith('project/' + project.id));
    respond({ isLast: true, issues: [issue], nextPageToken: null });
    await session.searchPage(search, signal);
    respond({ issueChangeLogs: [], nextPageToken: null });
    assert.deepEqual(await session.statusChangesPage({ issueIds: ['77'], maxResults: 50 }, signal), { issueChangeLogs: [] });
    const discovery = reader.open('local', selection, reader.prepare('local', selection).formVersion);
    respond(project);
    await discovery.project(signal);
    respond({ ...project, id: '100' });
    await assert.rejects(discovery.project(signal), failure('wrong-project'));
    assert.ok(calls.at(-1)!.url.endsWith('project/' + project.id));
});

test('a later search reporting a moved issue revokes prior history access, including pending pages', async () => {
    const { open, state, respond } = fixture();
    const session = open();
    await session.project(signal);
    respond({ isLast: true, issues: [issue] });
    await session.searchPage(search, signal);
    let finish!: (response: Response) => void;
    state.respond = () => new Promise(resolve => { finish = resolve; });
    const readHistory = () => session.issueChangesPage({ ...offset, issueId: '77' }, signal);
    const pending = readHistory();
    respond({ isLast: true, issues: [{ ...issue, fields: { ...issue.fields, project: { id: '1' } } }] });
    await assert.rejects(session.searchPage(search, signal), failure('wrong-project'));
    finish(Response.json({ ...page, values: [history] }));
    await assert.rejects(pending, failure('unverified-issue'));
    await assert.rejects(readHistory(), failure('unverified-issue'));
});

test('HTTP-date Retry-After survives as a delay and an already redirected response is refused', async t => {
    const { open, state } = fixture();
    t.mock.method(Date, 'now', () => Date.parse('2026-12-25T00:00:00Z'));
    state.respond = async () => new Response(null, { status: 503,
        headers: { 'Retry-After': 'Fri, 25 Dec 2026 00:01:00 GMT' } });
    await assert.rejects(open().project(signal), { code: 'http', status: 503, retryAfterMs: 60000 });
    state.respond = async () => Object.defineProperty(Response.json(project), 'redirected', { value: true });
    await assert.rejects(open().project(signal), failure('http'));
});

test('late search cannot restore permission after a newer bulk check lost the issue', async () => {
    const { state, open, respond } = fixture();
    const session = open();
    await session.project(signal);
    let resolve!: (response: Response) => void;
    state.respond = () => new Promise(done => { resolve = done; });
    const old = session.searchPage(search, signal);
    respond({ issues: [], issueErrors: [{ id: '77', errorMessage: 'private-body' }] });
    await session.issuesBatch(['77'], signal);
    resolve(Response.json({ isLast: true, issues: [issue] }));
    await assert.rejects(old, failure('unverified-issue'));
    await assert.rejects(session.issueChangesPage({ ...offset, issueId: '77' }, signal), failure('unverified-issue'));
});

test('history fallback ignores display names without system identity and preserves millisecond timestamps', async () => {
    const { open, respond } = fixture();
    const session = open();
    await session.project(signal);
    respond({ issues: [issue] });
    await session.issuesBatch(['77'], signal);
    respond({ ...page, values: [{ ...history, created: 1492070429000, items: [
        { field: 'status', toString: 'private-body' },
        { field: 'status', fieldtype: 'jira', from: '10', to: '11', fromString: 'Open', toString: 'Done' },
        { fieldId: 'customfield_10', field: 'status', fieldtype: 'jira', toString: 'private-body' },
    ] }] });
    const result = await session.issueChangesPage({ ...offset, issueId: '77' }, signal);
    safe(result);
    assert.deepEqual(result.values, [[event]]);
    assert.deepEqual(result.historyIds, ['80']);
    respond({ ...page, values: [{ ...history, items: [{ fieldId: 'summary' }] }] });
    const unrelated = await session.issueChangesPage({ ...offset, issueId: '77' }, signal);
    assert.deepEqual(unrelated.historyIds, ['80']);
    assert.deepEqual(unrelated.values, [[]]);
});
