import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { jiraClient, parseConnection } from '../../src/plugins/jira/client';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { CredentialStore } from '../../src/infrastructure/security/credential-store';

const config = { baseUrl: 'https://team.atlassian.net', email: 'user@example.com', apiToken: 'example-token' };

test('Jira fetches the selected saved analysis and preserves independent source results', async t => {
    const { Controller } = await import('../support/controller');
    const { createApp } = await import('../../src/server/app');
    const root = mkdtempSync(join(tmpdir(), 'ma-jira-sources-'));
    const meetingId = 'both-sources';
    const dir = join(root, 'recordings', meetingId);
    const hash = createHash('sha256').update(meetingId).digest('hex');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id: meetingId, meetingName: 'Fixture', status: 'completed', createdAt: '2026-01-01', files: [],
    }));
    for (const id of ['screen-ocr', 'ai-screen-analysis']) mkdirSync(join(root, 'plugins', id), { recursive: true });
    writeFileSync(join(root, 'plugins', 'screen-ocr', 'jira-' + hash + '.json'), JSON.stringify({ issueKeys: ['OCR-1'] }));
    const imageReport = join(root, 'plugins', 'ai-screen-analysis', 'jira-issue-keys-' + hash + '.json');
    writeFileSync(imageReport, JSON.stringify({
        status: 'failed',
        result: { detections: [{ issueKey: 'VISION-2', frames: [{ number: 1 }] }] },
    }));
    const calls: string[] = [];
    let failingKey = '';
    const jiraFetch: typeof fetch = async url => {
        const key = new URL(String(url)).pathname.split('/').at(-1)!;
        calls.push(key);
        if (key === failingKey) return new Response('Fixture failure', { status: 503 });
        return Response.json({ key, fields: { summary: key, status: { name: 'Open' } } });
    };
    const controller = new Controller(root, () => { throw Error('Unexpected meeting launch'); });
    const server = createApp(controller, {
        publicDir: 'public', jiraFetch,
        aiFetch: async () => assert.fail('Fetching Jira issues must use saved results'),
    });
    t.after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const request = (path: string, method = 'GET', body?: object) => fetch(base + path, {
        method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const query = '?meetingId=' + meetingId;
    const legacy = '/api/plugins/jira/issues' + query;
    const sources = '/api/plugins/jira/issue-sources' + query;
    assert.equal((await request('/api/plugins/jira/enabled', 'PUT', { enabled: true })).status, 200);
    assert.equal((await request('/api/plugins/jira/connection', 'PUT', config)).status, 200);
    assert.equal((await request(legacy, 'POST', { formVersion: (await (await request(legacy)).json()).formVersion })).status, 200);
    const listing = await request(sources);
    assert.equal(listing.status, 200);
    const before = await listing.json();
    assert.deepEqual(before.sources.map(({ id, result }: any) => [id, result?.issues[0]?.key]), [
        ['screen-ocr', 'OCR-1'], ['ai-screen-analysis', undefined],
    ]);
    assert.equal((await request(sources, 'POST', { source: 'invalid' })).status, 409);
    assert.equal((await request(sources, 'POST', { source: 'ai-screen-analysis', keys: ['OTHER-1'] })).status, 409);
    const fetched = await request(sources, 'POST', { source: 'ai-screen-analysis', formVersion: before.sources[1].formVersion });
    assert.equal(fetched.status, 200);
    assert.equal((await fetched.json()).issues[0].key, 'VISION-2');
    const after = await (await request(sources)).json();
    assert.deepEqual(after.sources.map(({ id, result }: any) => [id, result?.issues[0]?.key]), [
        ['screen-ocr', 'OCR-1'], ['ai-screen-analysis', 'VISION-2'],
    ]);
    assert.equal((await (await request(legacy)).json()).result.issues[0].key, 'OCR-1');
    const batch = '/api/plugins/jira/fetch-issue-sources' + query;
    const selection = (listing: typeof after) => listing.sources.map(({ id, formVersion }: any) => ({ source: id, formVersion }));
    const old = selection(after);
    assert.equal((await request('/api/plugins/jira/connection', 'PUT', { ...config, apiToken: 'changed-token' })).status, 200);
    const reviewed = selection(await (await request(sources)).json());
    assert.equal((await request(batch, 'POST', { selections: [reviewed[0], old[1]] })).status, 409);
    assert.equal((await request(batch, 'POST', { selections: [reviewed[0], reviewed[0]] })).status, 409);
    assert.equal(calls.length, 2, 'every requested source is validated before any transport');

    failingKey = 'VISION-2';
    const partial = await request(batch, 'POST', { selections: reviewed });
    assert.equal(partial.status, 200);
    assert.deepEqual((await partial.json()).outcomes, [
        { source: 'screen-ocr', unavailable: [] },
        { source: 'ai-screen-analysis', unavailable: ['VISION-2'] },
    ]);
    const saved = await (await request(sources)).text();
    assert.match(saved, /"summary":"VISION-2"/);
    assert.doesNotMatch(saved, /changed-token|example-token|user@example.com/);
    writeFileSync(imageReport, '{"status":"completed","result":{"detections":[]}}');
    assert.equal((await request(sources, 'POST', { source: 'ai-screen-analysis', formVersion: before.sources[1].formVersion })).status, 409);
    assert.deepEqual((await (await request(sources)).json()).sources.map(({ id }: any) => id), ['screen-ocr']);
    assert.deepEqual(calls, ['OCR-1', 'VISION-2', 'OCR-1', 'VISION-2']);
});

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

test('Jira summary context reads current cached details from both screen analysis sources', async t => {
    const { Controller } = await import('../support/controller');
    const { composeServices } = await import('../../src/server/composition');
    const root = mkdtempSync(join(tmpdir(), 'ma-jira-summary-'));
    const meetingId = 'jira-summary';
    const hash = createHash('sha256').update(meetingId).digest('hex');
    const dir = join(root, 'recordings', meetingId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id: meetingId, meetingName: 'Fixture', status: 'completed', createdAt: '2026-01-01', files: [],
    }));
    for (const id of ['screen-ocr', 'ai-screen-analysis']) mkdirSync(join(root, 'plugins', id), { recursive: true });
    const ocrReport = join(root, 'plugins', 'screen-ocr', 'jira-' + hash + '.json');
    writeFileSync(ocrReport, JSON.stringify({
        issueKeys: ['ABC-1', 'OCR-4'], intervals: [], firstCaptureMs: 0, timingNote: 'Approximate times',
    }));
    writeFileSync(join(root, 'plugins', 'ai-screen-analysis', 'jira-issue-keys-' + hash + '.json'), JSON.stringify({
        status: 'completed',
        result: { detections: ['ABC-1', 'AI-2'].map(issueKey => ({ issueKey, frames: [{ number: 1 }] })) },
    }));
    let activeSource = 'screen-ocr';
    let unavailableKey: string | undefined;
    const descriptions: Record<string, string> = {
        'ABC-1': 'The ticket describes an existing delivery check.',
        'AI-2': 'The ticket describes a second issue.',
        'OCR-4': 'The ticket describes an OCR-only issue.',
    };
    const calls: string[] = [];
    const services = composeServices(new Controller(root, () => { throw Error('Unexpected meeting launch'); }), {
        jiraFetch: async url => {
            const key = new URL(String(url)).pathname.split('/').at(-1)!;
            calls.push(key);
            if (key === unavailableKey) return new Response(null, { status: 404 });
            return Response.json({ key, fields: {
                summary: key, status: { name: 'Open' },
                description: activeSource === 'screen-ocr' && key === 'ABC-1' ? '' : descriptions[key],
            } });
        },
    });
    t.after(async () => {
        await services.close();
        rmSync(root, { recursive: true, force: true });
    });
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    jiraConnection(root).save(config);
    await services.plugins.route('jira', 'issues', meetingId, 'POST', async () => ({
        formVersion: (await services.plugins.route('jira', 'issues', meetingId) as { formVersion: string }).formVersion,
    }));
    activeSource = 'ai-screen-analysis';
    await services.plugins.route('jira', 'issue-sources', meetingId, 'POST', async () => ({ source: activeSource, formVersion: (await services.plugins.route('jira', 'issue-sources', meetingId) as any).sources[1].formVersion }));

    async function summaryContext() {
        const { fragments, warnings } = await services.plugins.beforeSummaryGeneration(meetingId);
        assert.deepEqual(warnings, []);
        return fragments.map(({ pluginId, source, kind, finalOnly, content }) => ({
            pluginId, source, kind, finalOnly, ...JSON.parse(content),
        }));
    }

    assert.deepEqual(await summaryContext(), [
        { pluginId: 'jira', source: 'Jira Cloud', kind: 'jira-issues', finalOnly: true,
            key: 'ABC-1', title: 'ABC-1', status: 'Open', description: 'The ticket describes an existing delivery check.' },
        { pluginId: 'jira', source: 'Jira Cloud', kind: 'jira-issues', finalOnly: true,
            key: 'OCR-4', title: 'OCR-4', status: 'Open', description: 'The ticket describes an OCR-only issue.' },
        { pluginId: 'jira', source: 'Jira Cloud', kind: 'jira-issues', finalOnly: true,
            key: 'AI-2', title: 'AI-2', status: 'Open', description: 'The ticket describes a second issue.' },
    ]);
    descriptions['OCR-4'] = 'Ж'.repeat(5000);
    activeSource = 'screen-ocr';
    await services.plugins.route('jira', 'issues', meetingId, 'POST', async () => ({
        formVersion: (await services.plugins.route('jira', 'issues', meetingId) as { formVersion: string }).formVersion,
    }));
    const longIssue = (await summaryContext()).find(issue => issue.key === 'OCR-4');
    assert.equal(longIssue.descriptionTruncated, true);
    assert.match(longIssue.description, /^Ж{2000,4000}$/u);
    const automate = () => services.plugins.runAutomationStep('jira:issues', meetingId, undefined, new AbortController().signal);
    const automated = await automate();
    const { fragments } = await services.plugins.beforeSummaryGeneration(meetingId);
    assert.deepEqual(automated.map(({ source, kind, finalOnly }) => ({ source, kind, finalOnly })),
        fragments.map(({ source, kind, finalOnly }) => ({ source, kind, finalOnly })));
    assert.ok(automated.every((fragment, index) => fragment.content === fragments[index]?.content));
    unavailableKey = 'OCR-4';
    await assert.rejects(automate(), /Some Jira issues could not be loaded/);
    assert.equal((await summaryContext()).find(issue => issue.key === 'OCR-4')?.description, longIssue.description);
    writeFileSync(ocrReport, JSON.stringify({ issueKeys: ['ABC-1'] }));
    assert.deepEqual((await summaryContext()).map(issue => issue.key), ['ABC-1', 'AI-2']);
    jiraConnection(root).save({ ...config, email: 'other@example.com' });
    assert.deepEqual(await summaryContext(), []);
    assert.deepEqual(calls, ['ABC-1', 'OCR-4', 'ABC-1', 'AI-2', 'ABC-1', 'OCR-4', 'ABC-1', 'OCR-4', 'ABC-1', 'OCR-4']);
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
    assert.equal(issue?.descriptionTruncated, true);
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

test('Jira resolves daily numbers from the schedule and drops stale transcript context after reassignment', async t => {
    const { Controller } = await import('../support/controller');
    const { composeServices } = await import('../../src/server/composition');
    const root = mkdtempSync(join(tmpdir(), 'ma-jira-daily-'));
    const dir = join(root, 'recordings', 'daily');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id: 'daily', meetingName: 'Daily', scheduleId: 'rule', status: 'completed', createdAt: '2026-01-01', files: [],
    }));
    const text = 'Посмотрела задачку 40 59.';
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
        audioFileId: 'audio', audioFile: 'audio.webm', language: 'ru', diarize: true, model: 'nova-3',
        createdAt: '2026-01-01', text, segments: [{ start: 0, end: 4, text, speaker: 0 }],
    } }));
    const controller = new Controller(root, () => assert.fail('Unexpected meeting launch'));
    const project = controller.projects.create('Daily team');
    const rule = { id: 'rule', name: 'Daily', summaryPrompt: '', projectId: project.id };
    const calls: string[] = [];
    const services = composeServices(controller, {
        schedules: () => [rule],
        jiraFetch: async url => {
            calls.push(new URL(String(url)).pathname);
            return Response.json({ key: 'MC-4059', fields: { summary: 'Import', description: 'Check the catalog' } });
        },
    });
    t.after(async () => { await services.close(); rmSync(root, { recursive: true, force: true }); });
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    jiraConnection(root).save(config);
    mkdirSync(join(root, 'plugins', 'jira'), { recursive: true });
    writeFileSync(join(root, 'plugins', 'jira', 'project-' + project.id + '.json'), JSON.stringify({
        site: config.baseUrl, id: '10001', key: 'MC', name: 'Catalog', revision: 'v1',
    }));
    const fetchDaily = () => services.plugins.route('jira', 'issue-sources', 'daily', 'POST', async () => ({ source: 'transcript', formVersion: (await services.plugins.route('jira', 'issue-sources', 'daily') as any).sources[0].formVersion }));
    await fetchDaily();
    const context = () => services.plugins.beforeSummaryGeneration('daily');
    assert.equal(JSON.parse((await context()).fragments[0].content).description, 'Check the catalog');
    rule.projectId = controller.projects.create('Other team').id;
    assert.deepEqual((await context()).fragments, []);
    await assert.rejects(fetchDaily(), /no saved Jira issue keys/);
    assert.deepEqual(calls, ['/rest/api/3/issue/MC-4059']);
});

test('legacy Jira reads share the write deadline and retain safe errors and single PUT semantics', async t => {
    const timer = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => timer.signal);
    const calls: RequestInit[] = [];
    const client = jiraClient(async (_, init) => {
        calls.push(init!);
        return new Response('private', { status: 403 });
    }, config, new AbortController().signal);
    assert.deepEqual(await client.project('ABC'), { message: 'Jira denied access.' });
    assert.deepEqual(await client.projectStatuses('123'), { message: 'Jira denied access.' });
    await assert.rejects(client.setMeetingComment('123','example'), /Jira denied access/);
    assert.deepEqual(calls.map(c => c.method ?? 'GET'), ['GET','GET','PUT']);
    assert.equal(new Set(calls.map(c => c.signal)).size, 1);
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments), [[15000]]);
    timer.abort();
    assert.equal(client.expired, true);
    assert.deepEqual(await client.check(), { valid: false, message: 'The Jira request timed out or was cancelled.' });
    await assert.rejects(client.setMeetingComment('123','example'));
    assert.equal(calls.length, 3);
});

test('host read helper rejects unsafe project, ID and date fragments independently of the SDK caller', async () => {
    const { requestJiraRead } = await import('../../src/plugins/jira');
    let requests = 0;
    const transport: typeof fetch = async () => { requests++; return Response.json({}); };
    const search = { mode: 'updated', start: '2026-01-01', maxResults: 50 } as const;
    for (const op of [
        { kind: 'project', id: '..' },
        { kind: 'search', id: '1 OR project=2', search },
        { kind: 'search', id: '1', search: { ...search, statusIds: ['2) OR (1=1'] } },
        { kind: 'search', id: '1', search: { ...search, start: 'x" OR "x' } },
    ] as const) {
        await assert.rejects(requestJiraRead(transport, config, op, new AbortController().signal));
    }
    assert.equal(requests, 0);
});
