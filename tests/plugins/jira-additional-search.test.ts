import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collect, query, selection } from '../../src/plugins/jira/additional-search';
import { fixture, issue, project } from './jira-analytics-fixtures';

const connection = fixture().connection;
const input = { enabled: true, mode: 'jql', insights: false, summary: true, scopeVersion: 'v1' };
const choose = (jql: string) => selection({ ...input, jql }, 'v1', connection);
const config = choose('project = ANY OR (status = 1 AND assignee = currentUser())');
const signal = new AbortController().signal;
test('scope encloses the complete predicate and accepts quoted sort fields and string literals', () => {
    assert.equal(query('27', config), 'project = 27 AND (project = ANY OR (status = 1 AND assignee = currentUser())) ORDER BY id ASC');
    const text = 'summary ~ "a) OR (b order by" order BY "Target date" ASC, cf[12] DESC';
    assert.equal(query('27', choose(text)), 'project = 27 AND (summary ~ "a) OR (b order by") order BY "Target date" ASC, cf[12] DESC');
    for (const bad of ['project = 1) OR (project=2', 'order by key', 'summary = "x', 'key = 1 /*', 'status=1 ORDER BY key) OR (id',
        'key=1 ORDER BY id DESC ORDER BY id', 'a=1 \\u0029 OR (b=2)', 'project=1;project=2', 'summary ~ "' + connection.apiToken + '"'])
        assert.throws(() => choose(bad));
    assert.throws(() => query('27 OR id', config));
});

test('limited search projects only safe fields, exposes late page failure and rejects foreign rows', async () => {
    const first = issue(1);
    first.fields.summary = 'hidden ' + connection.apiToken;
    const calls: string[] = [];
    const result = await collect(async (url, init) => {
        calls.push(String(url));
        assert.equal(init?.method, 'POST');
        assert.equal(init.redirect, 'error');
        const request = JSON.parse(String(init.body));
        assert.deepEqual(request.fields, ['project', 'summary', 'description', 'status', 'issuetype', 'updated']);
        if (request.nextPageToken) return new Response(null, { status: 503 });
        return Response.json({ issues: [first], nextPageToken: 'next', isLast: false });
    }, connection, project, config, signal, () => {});
    assert.deepEqual(calls, Array(2).fill(connection.baseUrl + '/rest/api/3/search/jql'));
    assert.equal(result.status, 'Partial');
    assert.equal(result.issues.length, 1);
    assert.ok(!JSON.stringify(result).includes(connection.apiToken));
    assert.ok(!JSON.stringify(result).includes('priority'));
    const foreign = issue(2);
    foreign.fields.project.id = '99';
    await assert.rejects(collect(async () => Response.json({ issues: [first, foreign], isLast: true }),
        connection, project, config, signal, () => {}), /out-of-scope/);
});

test('repeated cursors and duplicate rows cannot cause a loop, and the total byte limit is explicit', async () => {
    const jira = fixture();
    jira.override = () => Response.json({ issues: [issue(1)], isLast: false, nextPageToken: 'same' });
    const read = () => collect(jira.jiraFetch, connection, project, config, signal, () => {});
    const repeated = await read();
    assert.equal(repeated.status, 'Partial');
    assert.equal(repeated.issues.length, 1);
    assert.equal(jira.calls.length, 2);
    jira.override = ({ body }) => Response.json({ issues: Array.from({ length: 25 }, (_, i) => {
        const row = issue(i + 1 + Number(body.nextPageToken ?? 0));
        return { ...row, fields: { ...row.fields, description: '字'.repeat(1600) } };
    }), isLast: !!body.nextPageToken, nextPageToken: body.nextPageToken ? undefined : '25' });
    const bounded = await read();
    assert.equal(bounded.status, 'Partial');
    assert.ok(bounded.reasons.includes('size limit'));
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.issues)) <= 128 * 1024);
});

test('malformed descriptions cannot silently claim complete coverage', async () => {
    const row = issue(1);
    const data = { ...row, fields: { ...row.fields, description: { opaque: true } } };
    const result = await collect(async () => Response.json({ issues: [data], isLast: true }), connection,
        project, config, signal, () => {});
    assert.equal(result.status, 'Partial');
});
