import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { jiraClient, parseConnection } from '../../src/plugins/jira/client';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { CredentialStore } from '../../src/infrastructure/security/credential-store';

const config = { baseUrl: 'https://team.atlassian.net', email: 'user@example.com', apiToken: 'example-token' };

test('Jira accepts only site origins and never reuses a saved token for a different account', () => {
    for (const baseUrl of [
        'http://team.atlassian.net', 'https://team.atlassian.net.evil.example', 'https://team.atlassian.net@127.0.0.1',
        'https://sub.team.atlassian.net', 'https://team.atlassian.net/admin', 'https://team.atlassian.net?url=evil',
    ]) {
        assert.equal(parseConnection({ ...config, baseUrl }), undefined);
    }
    assert.deepEqual(parseConnection({ ...config, baseUrl: 'https://TEAM.atlassian.net/', apiToken: '' }, config), config);
    assert.equal(parseConnection({ ...config, email: 'other@example.com', apiToken: '' }, config), undefined);
    assert.equal(parseConnection({ ...config, baseUrl: 'https://other.atlassian.net', apiToken: '' }, config), undefined);
});

test('Jira reads reject redirects and redact echoed credentials before limiting display text', async () => {
    let calls = 0;
    const transport: typeof fetch = async (_, options) => {
        calls++;
        assert.equal(options?.redirect, 'error');
        const auth = new Headers(options.headers).get('authorization')!;
        assert.equal(auth, 'Basic ' + Buffer.from(config.email + ':' + config.apiToken).toString('base64'));
        return calls === 1 ? Response.redirect('https://unrelated.example') : Response.json({
            key: 'ABC-2',
            fields: {
                summary: 'a'.repeat(995) + config.apiToken,
                status: { name: config.apiToken },
                description: { type: 'doc', content: [{ type: 'text', text: 'a'.repeat(3995) + auth.slice(6) }] },
            },
        });
    };
    const client = jiraClient(transport, config, new AbortController().signal);
    assert.equal((await client.check()).valid, false);
    const issue = await client.issue('ABC-1');
    assert.equal(calls, 2);
    assert.equal(issue?.status, '[redacted]');
    assert.equal(issue?.url, config.baseUrl + '/browse/ABC-2');
    assert.equal(issue?.summary, 'a'.repeat(995) + '[reda');
    assert.equal(issue?.description, 'a'.repeat(3995) + '[reda');
});

test('Jira credentials preserve other namespaces and fail closed on damaged storage', t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-jira-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = new CredentialStore(root);
    const other = { deepgram: 'anonymous-fixture', pluginSecrets: { other: { token: 'another-fixture' } } };
    store.write(other);
    jiraConnection(root).save(config);
    assert.deepEqual(jiraConnection(root).get(), config);
    assert.deepEqual(store.read(), {
        ...other, pluginSecrets: { ...other.pluginSecrets, jira: config },
    });
    const file = join(root, 'settings/api-keys.json');
    assert.doesNotMatch(readFileSync(file, 'utf8'), /example-token/);
    writeFileSync(file, 'damaged');
    assert.throws(() => jiraConnection(root).save(config), /Cannot decrypt credentials/);
    assert.equal(readFileSync(file, 'utf8'), 'damaged');
});

test('Jira project binding is scoped to the local project and loads workflow statuses by issue type', async t => {
    const { Controller } = await import('../support/controller');
    const { createApp } = await import('../../src/server/app');
    const root = mkdtempSync(join(tmpdir(), 'ma-jira-project-'));
    const controller = new Controller(root, () => { throw Error('Unexpected meeting launch'); });
    const pim = controller.projects.create('PIM');
    const hrm = controller.projects.create('HRM');
    const calls: string[] = [];
    let beforeStatuses: (() => Promise<void>) | undefined;
    const server = createApp(controller, { publicDir: 'public', jiraFetch: async url => {
        const { pathname } = new URL(String(url));
        calls.push(pathname);
        if (pathname === '/rest/api/3/project/PIM')
            return Response.json({ id: '10001', key: 'PIM', name: 'Product Information' });
        if (pathname === '/rest/api/3/project/HRM')
            return Response.json({ id: '10002', key: 'HRM', name: 'Human Resources' });
        if (pathname === '/rest/api/3/project/10001/statuses') {
            await beforeStatuses?.();
            return Response.json([
                { id: '1', name: 'Bug', statuses: [{ id: '100', name: 'Open' }, { id: '102', name: 'Verified' }] },
                { id: '2', name: 'Task', statuses: [{ id: '100', name: 'Open' }] },
            ]);
        }
        return Response.json({ error: config.apiToken }, { status: 404 });
    } });
    t.after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const get = (path: string) => fetch(base + path);
    const send = (method: string, path: string, value: unknown, headers = {}) => fetch(base + path, {
        method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value),
    });
    const put = (path: string, value: unknown) => send('PUT', path, value);
    const binding = '/api/projects/' + pim.id + '/jira';
    const statuses = (revision: string) => send('POST', binding + '/statuses', { revision });
    const enable = (enabled: boolean) => put('/api/plugins/jira/enabled', { enabled });
    assert.equal((await get(binding)).status, 409);
    assert.equal((await enable(true)).status, 200);
    assert.equal((await put('/api/plugins/jira/connection', config)).status, 200);
    assert.equal((await put('/api/projects/missing/jira', { key: 'PIM' })).status, 404);
    assert.equal((await put(binding, { key: 'PIM-123' })).status, 400);
    assert.deepEqual(calls, []);

    const saved = await put(binding, { key: ' pim ' });
    assert.equal(saved.status, 200);
    const { project: { revision, ...project } } = await saved.json();
    assert.deepEqual(project, { key: 'PIM', name: 'Product Information' });
    assert.equal(typeof revision, 'string');
    assert.equal((await (await get('/api/projects/' + hrm.id + '/jira')).json()).project, null);
    const rejected = await put(binding, { key: 'UNKNOWN' });
    assert.equal(rejected.status, 409);
    assert.doesNotMatch(await rejected.text(), /example-token/);
    assert.deepEqual((await (await get(binding)).json()).project, { ...project, revision });
    assert.equal((await send('POST', binding + '/statuses', { revision }, { Origin: 'https://other.invalid' })).status, 403);
    assert.deepEqual((await (await statuses(revision)).json()).issueTypes, [
        { name: 'Bug', statuses: ['Open', 'Verified'] },
        { name: 'Task', statuses: ['Open'] },
    ]);
    assert.deepEqual(calls, ['/rest/api/3/project/PIM', '/rest/api/3/project/UNKNOWN', '/rest/api/3/project/10001/statuses']);

    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { beforeStatuses = () => { resolve(); return held; }; });
    const pending = statuses(revision);
    await Promise.race([started, pending.then(() => assert.fail('Status request returned before reaching Jira'))]);
    try {
        assert.equal((await put('/api/plugins/jira/connection', { ...config, apiToken: 'replacement-token' })).status, 200);
    } finally { release(); }
    assert.equal((await pending).status, 409);

    const replacement = await put(binding, { key: 'HRM' });
    assert.equal(replacement.status, 200);
    const currentRevision = (await replacement.json()).project.revision;
    assert.notEqual(currentRevision, revision);
    assert.equal((await statuses(revision)).status, 409);
    assert.equal((await enable(false)).status, 200);
    assert.equal((await statuses(currentRevision)).status, 409);
    assert.equal(calls.length, 5);
    assert.equal((await enable(true)).status, 200);
    assert.equal((await (await get(binding)).json()).project.key, 'HRM');
    assert.equal((await put('/api/plugins/jira/connection', { ...config, baseUrl: 'https://other.atlassian.net' })).status, 200);
    assert.equal((await statuses(currentRevision)).status, 409);
    assert.equal(calls.length, 5);
});
