import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Controller } from '../../src/core/meetings/controller';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import type { JiraIssueUpdateDraft } from '../../src/plugins/jira/issue-updates';
import { summaryAdditions } from '../../src/plugins/jira/summary-additions';
import { composeServices } from '../../src/server/composition';

const summary = 'Task remains open.  Срок — пятница!';
const profile = { name: 'Local', baseUrl: 'https://old.invalid/v1', model: 'old', apiKey: 'fixture-secret' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface PreviewState {
    includedWithSummary?: boolean;
    copiedFromSummary?: boolean;
    busy: boolean;
    summaryStale: boolean;
    destination?: { endpoint: string; model: string; confirmation?: string };
    sources: { id: string; formVersion: string; status: string; stale: boolean; draft?: JiraIssueUpdateDraft; error?: string;
        publish?: { issueKey: string; formVersion: string }[];
    }[];
}

async function fixture(t: TestContext, jiraFetch: typeof fetch = async () => { throw Error('Unexpected Jira request'); }) {
    const root = mkdtempSync(join(tmpdir(), 'jira-preview-'));
    const dir = join(root, 'recordings', 'demo');
    mkdirSync(dir, { recursive: true });
    const date = '2026-01-01T10:00:00Z';
    writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'demo', status: 'completed', createdAt: date, files: [] }));
    const transcript = { audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: false,
        model: 'nova-3', createdAt: date, text: summary, segments: [] };
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript }));
    const calls: { url: string; model: string; body: string; authorization: string | null }[] = [];
    const model = { reply: async (_signal: AbortSignal) => '{"issues":[]}' };
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller, {
        jiraFetch,
        aiFetch: async (url, init) => {
            calls.push({ body: String(init?.body), url: String(url), model: JSON.parse(String(init?.body)).model,
                authorization: new Headers(init?.headers).get('Authorization') });
            const content = calls.length === 1 ? summary : await model.reply(init!.signal!);
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
        },
    });
    t.after(async () => { await services.close(); rmSync(root, { recursive: true, force: true }); });
    await services.ready;
    const { id } = services.compatibleModels.save(undefined, profile);
    services.ai.select(id);
    await services.summaries.start('demo', { formVersion: (await services.summaries.form('demo')).formVersion });
    for (let i = 0; i < 100 && services.summaries.isRunning('demo'); i++) await setImmediate();
    assert.equal(services.summaries.get('demo').result?.text, summary);
    const baseUrl = 'https://demo.atlassian.net', email = 'demo@example.org';
    jiraConnection(root).save({ baseUrl, email, apiToken: 'fixture' });
    const store = new ScopedStore(root);
    store.write(['plugins', 'screen-ocr', 'jira-' + hash('demo') + '.json'], { issueKeys: ['DEMO-1'] });
    const saveIssue = (description: string, descriptionTruncated = false) => store.write(['plugins', 'jira', 'meeting-issues-' + hash('demo') + '.json'], {
        scope: hash(JSON.stringify([baseUrl, email, ['DEMO-1']])), unavailable: [],
        issues: [{ key: 'DEMO-1', summary: 'Task', status: 'Open', description, url: baseUrl + '/browse/DEMO-1',
            ...(descriptionTruncated && { descriptionTruncated }) }],
    });
    saveIssue('First version');
    await services.plugins.setEnabled('jira', true);
    const status = () => services.plugins.route('jira', 'issue-updates', 'demo') as Promise<PreviewState>;
    const submit = (formVersion: unknown, confirmation?: string, source = 'screen-ocr') =>
        services.plugins.route('jira', 'issue-updates', 'demo', 'POST', async () => ({ source, formVersion, confirmation }));
    const start = async (confirmation?: string) => submit((await status()).sources[0].formVersion, confirmation);
    const file = join(dir, 'summary.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    // Historical summaries keep the original explicitly confirmed workflow.
    delete saved.result.pluginOutput;
    writeFileSync(file, JSON.stringify(saved));
    const update = (patch: Partial<typeof profile>) => services.compatibleModels.save(id, { ...profile, ...patch });
    return { id, controller, status, start, submit, calls, saved, file, update, services, model, dir, saveIssue, store };
}

test('Jira uses the saved additions verbatim even when the cached Jira description was shortened', async t => {
    const writes: unknown[] = [];
    const f = await fixture(t, async (_, options) => {
        if (options?.method === 'PUT') {
            writes.push(JSON.parse(String(options.body)));
            return new Response(null, { status: 204 });
        }
        return Response.json({
            id: '1', key: 'DEMO-1', fields: { customfield_17589: null },
            names: { customfield_17589: 'Meeting Assistant Comment' },
            schema: { customfield_17589: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:longtext' } },
        });
    });
    const text = '- Уточнить сроки.\n- Сохранить настройки.';
    f.saved.result.text = [
        '## DEMO-1 / DEMO-2 — Related tasks', '**Дополнения к Jira:**', text,
        '**Решения:** This section is separate.', '## Notes', '**Дополнения к Jira:** Neither task owns this note.',
    ].join('\n');
    f.saved.result.pluginOutput = { pluginId: 'jira' };
    writeFileSync(f.file, JSON.stringify(f.saved));
    f.saveIssue('Shortened description', true);
    const state = await f.status();
    assert.equal(state.copiedFromSummary, true);
    assert.deepEqual(state.sources[0].draft?.issues, [{ issueKey: 'DEMO-1', text, evidence: text }]);
    assert.equal(state.sources[0].status, 'completed');
    assert.equal(state.sources[0].formVersion, undefined);
    assert.equal(writes.length, 0);
    await assert.rejects(f.start(), /read from the saved summary/);

    const [selection] = state.sources[0].publish ?? [];
    assert.ok(selection);
    await f.services.plugins.route('jira', 'publish-issue-update', 'demo', 'POST',
        async () => ({ source: 'screen-ocr', issueKey: selection.issueKey, formVersion: selection.formVersion }));
    assert.deepEqual(writes, [{ fields: { customfield_17589: text } }]);
    assert.equal(f.calls.length, 1, 'Only the initial summary used a model');
});

test('Jira publication rejects a concurrent send and revalidates the draft after checking the field', async t => {
    let fieldRead!: () => void;
    let releaseField!: () => void;
    const reading = new Promise<void>(resolve => { fieldRead = resolve; });
    const held = new Promise<void>(resolve => { releaseField = resolve; });
    const writes: unknown[] = [];
    const f = await fixture(t, async (url, options) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/editmeta')) return Response.json({ fields: {} });
        if (options?.method === 'PUT') {
            writes.push(options.body);
            return new Response(null, { status: 204 });
        }
        fieldRead();
        await held;
        return Response.json({
            id: '1', key: 'DEMO-1', fields: { customfield_17589: null },
            names: { customfield_17589: 'Meeting Assistant Comment' },
            schema: { customfield_17589: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:longtext' } },
        });
    });
    saveAdditions(f, 'Keep it open.');
    const { publish } = (await f.status()).sources[0];
    assert.ok(publish?.length);
    const selection = { source: 'screen-ocr', issueKey: publish[0].issueKey, formVersion: publish[0].formVersion };
    const send = () => f.services.plugins.route('jira', 'publish-issue-update', 'demo', 'POST', async () => selection);
    const pending = send();
    try {
        await Promise.race([reading, pending]);
        await assert.rejects(send(), /already being sent/);
        f.saveIssue('Refetched while reading Jira');
        const rejected = assert.rejects(pending, /refresh the Jira update preview/i);
        releaseField();
        await rejected;
    } finally { releaseField(); }
    assert.deepEqual(writes, []);
    assert.equal(f.calls.length, 1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const legacyKey = ['plugins', 'jira', 'issue-update-draft-' + hash(JSON.stringify(['demo', 'screen-ocr'])) + '.json'];
const cachedKey = ['plugins', 'jira', 'meeting-issues-' + hash('demo') + '.json'];

function saveAdditions(f: Fixture, block: string) {
    const text = '## DEMO-1 — Checkout\n**Jira additions:**\n' + block;
    writeFileSync(f.file, JSON.stringify({ ...f.saved, result: { ...f.saved.result, text } }));
    return text;
}

function legacyRecord(f: Fixture, text = 'Keep it open.', evidence?: string) {
    const snapshot = f.store.read(cachedKey) as { issues: unknown[]; unavailable: unknown[] };
    const { createdAt } = f.saved.result;
    const version = hash(JSON.stringify([{ text: summary, createdAt }, { issues: snapshot.issues, unavailable: snapshot.unavailable }]));
    return { status: 'completed', version, draft: { meetingId: 'demo', summaryCreatedAt: createdAt,
        issues: [{ issueKey: 'DEMO-1', text, ...(evidence && { evidence }) }] } };
}

test('the normal summary request includes Jira formatting and its displayed text becomes the preview', async t => {
    const f = await fixture(t);
    const block = '- Keep checkout open through Friday.';
    const output = '## DEMO-1 — Checkout\n**Jira additions:**\n' + block;
    f.model.reply = async () => output;
    await f.services.summaries.start('demo', {
        formVersion: (await f.services.summaries.form('demo')).formVersion, regenerate: true,
    });
    for (let i = 0; i < 100 && f.services.summaries.isRunning('demo'); i++) await setImmediate();
    const result = f.services.summaries.get('demo').result;
    assert.equal(result?.text, output);
    assert.equal(result?.requests, 1);
    assert.equal(result?.pluginOutput, undefined);
    const { messages } = JSON.parse(f.calls[1].body);
    assert.match(messages[0].content, /Jira additions/);
    assert.match(messages[1].content, /First version/);
    const state = await f.status();
    assert.equal(state.copiedFromSummary, true);
    assert.deepEqual(state.sources[0].draft?.issues, [{ issueKey: 'DEMO-1', text: block, evidence: block }]);
    assert.equal(state.destination, undefined);
    assert.equal(f.calls.length, 2);
});

for (const change of ['no changes', 'Jira details', 'summary text', 'AI address', 'AI model', 'AI key', 'legacy connection', 'restored AI address']) {
    test('D07 historical draft POST cannot send a model request after ' + change, async t => {
        const f = await fixture(t);
        if (change === 'Jira details') f.saveIssue('Refetched issue');
        if (change === 'summary text') saveAdditions(f, 'Replacement');
        if (change === 'AI address' || change === 'restored AI address') f.update({ baseUrl: 'https://other.invalid' });
        if (change === 'restored AI address') f.update({ baseUrl: profile.baseUrl });
        if (change === 'AI model') f.update({ model: 'new' });
        if (change === 'AI key') f.update({ apiKey: 'rotated-secret' });
        if (change === 'legacy connection') {
            delete f.saved.result.connectionRevision;
            writeFileSync(f.file, JSON.stringify(f.saved));
        }
        for (const formVersion of [null, '', 'old-form'])
            await assert.rejects(f.submit(formVersion, 'old-confirmation'), /read from the saved summary/);
        const state = await f.status();
        assert.equal(state.destination, undefined);
        assert.equal(state.sources[0].formVersion, undefined);
        assert.doesNotMatch(JSON.stringify(state), /fixture-secret|rotated-secret/);
        assert.equal(f.calls.length, 1);
    });
}

test('D07 identical Jira snapshots from different sources cannot share a publish selection', async t => {
    const f = await fixture(t);
    saveAdditions(f, 'Keep it open.');
    const other = 'ai-screen-analysis';
    f.store.write(['plugins', other, 'jira-issue-keys-' + hash('demo') + '.json'], {
        status: 'completed', result: { detections: [{ issueKey: 'DEMO-1' }] },
    });
    f.store.write(['plugins', 'jira', 'meeting-issues-' + hash(JSON.stringify(['demo', other])) + '.json'],
        f.store.read(cachedKey));
    const { sources } = await f.status();
    const ocr = sources.find(item => item.id === 'screen-ocr')?.publish?.[0];
    const ai = sources.find(item => item.id === other)?.publish?.[0];
    assert.ok(ocr && ai);
    assert.notEqual(ocr.formVersion, ai.formVersion);
    await assert.rejects(f.services.plugins.route('jira', 'publish-issue-update', 'demo', 'POST',
        async () => ({ source: other, issueKey: ocr.issueKey, formVersion: ocr.formVersion })), /review/i);
    assert.equal(f.calls.length, 1);
});

for (const change of ['changed summary', 'changed Jira snapshot', 'rotated Jira token', 'missing Jira source', 'invalid version']) {
    test('D07 an old publish selection is rejected before transport after ' + change, async t => {
        let requests = 0;
        const f = await fixture(t, async () => { requests++; throw Error('Unexpected Jira request'); });
        saveAdditions(f, 'Original.');
        const selection = (await f.status()).sources[0].publish?.[0];
        assert.ok(selection);
        if (change === 'changed summary') saveAdditions(f, 'Replacement.');
        if (change === 'changed Jira snapshot') f.saveIssue('Refetched issue');
        if (change === 'rotated Jira token') jiraConnection(f.controller.root).save({
            baseUrl: 'https://demo.atlassian.net', email: 'demo@example.org', apiToken: 'rotated',
        });
        if (change === 'missing Jira source') f.store.removeFiles([cachedKey]);
        const formVersion = change === 'invalid version' ? 'unknown' : selection.formVersion;
        await assert.rejects(f.services.plugins.route('jira', 'publish-issue-update', 'demo', 'POST',
            async () => ({ source: 'screen-ocr', issueKey: selection.issueKey, formVersion })), /review/i);
        assert.equal(requests, 0);
        assert.equal(f.calls.length, 1);
    });
}

for (const [label, evidence, issueKey] of [
    ['empty', '', 'DEMO-1'], ['spaces', '  ', 'DEMO-1'], ['period', '.', 'DEMO-1'], ['dash', ' — ', 'DEMO-1'],
    ['non-verbatim', ' Task remains open.', 'DEMO-1'], ['foreign key', 'Task remains open.', 'OTHER-9'],
]) {
    test('D19 rejects historical integrated draft with ' + label + ' evidence or issue', async t => {
        const f = await fixture(t);
        const issue = { key: 'DEMO-1', title: 'Task', status: 'Open', description: 'First version', url: 'https://demo.atlassian.net/browse/DEMO-1' };
        f.saved.result.pluginOutput = { pluginId: 'jira', data: {
            inputs: [{ issueKey: issue.key, url: issue.url,
                version: hash(JSON.stringify([issue.key, issue.title, issue.status, issue.description, issue.url])) }],
            issues: [{ issueKey, text: 'Task completed', evidence }],
        } };
        writeFileSync(f.file, JSON.stringify(f.saved));
        const source = (await f.status()).sources[0];
        assert.equal(source.draft, undefined);
        assert.equal(source.publish, undefined);
        assert.equal(f.calls.length, 1);
    });
}

test('D19 existing local drafts keep their verbatim quote and flag summary, transcript and Jira changes', async t => {
    const f = await fixture(t);
    const record = legacyRecord(f, 'Task completed', '  Срок — пятница!');
    f.store.write(legacyKey, record);
    assert.deepEqual((await f.status()).sources[0].draft, record.draft);
    await f.services.plugins.setEnabled('jira', false);
    await assert.rejects(f.status(), /disabled/);
    await f.services.plugins.setEnabled('jira', true);
    assert.deepEqual((await f.status()).sources[0].draft, record.draft);
    const path = join(f.dir, 'transcription.json');
    const original = readFileSync(path, 'utf8');
    const next = JSON.parse(original);
    next.transcript.text = 'Different discussion';
    writeFileSync(path, JSON.stringify(next));
    assert.equal((await f.status()).summaryStale, true);
    writeFileSync(path, original);
    assert.equal((await f.status()).summaryStale, false);
    writeFileSync(f.file, JSON.stringify({ ...f.saved, result: { ...f.saved.result, text: 'Changed' } }));
    assert.equal((await f.status()).sources[0].stale, true);
    writeFileSync(f.file, JSON.stringify(f.saved));
    f.saveIssue('Revised description');
    assert.equal((await f.status()).sources[0].stale, true);
    f.saveIssue('First version');
    assert.deepEqual((await f.status()).sources[0].draft, record.draft);
    assert.equal((await f.status()).sources[0].stale, false);
    assert.equal(f.calls.length, 1);
});

for (const status of ['completed', 'running', 'failed', 'interrupted']) {
    test('D19 restart preserves historical ' + status + ' draft data without retries', async t => {
        const f = await fixture(t);
        const previous = legacyRecord(f);
        if (status !== 'completed') f.saveIssue('Refetched while preparing');
        const record = status === 'completed' ? previous : {
            status, version: legacyRecord(f).version, previous, ...(status === 'failed' && { error: 'Prior failure' }),
        };
        f.store.write(legacyKey, record);
        await f.services.close();
        let requests = 0;
        const unexpected = async () => { requests++; throw Error('Unexpected request'); };
        const restarted = composeServices(new Controller(f.controller.root, () => { throw Error('Unexpected worker'); }),
            { aiFetch: unexpected, jiraFetch: unexpected });
        t.after(() => restarted.close());
        await restarted.ready;
        const view = await restarted.plugins.route('jira', 'issue-updates', 'demo') as PreviewState;
        assert.deepEqual(view.sources[0].draft, previous.draft);
        assert.equal(view.sources[0].stale, status !== 'completed');
        if (status === 'running') assert.match(view.sources[0].error ?? '', /interrupted/);
        if (status === 'failed') assert.equal(view.sources[0].error, 'Prior failure');
        assert.deepEqual(f.store.read(legacyKey), record);
        assert.equal(requests, 0);
    });
}

test('D19 new summary additions take precedence without rewriting previous drafts', async t => {
    const f = await fixture(t);
    const previous = legacyRecord(f);
    f.store.write(legacyKey, previous);
    const text = 'New checkout update.';
    saveAdditions(f, text);
    const source = (await f.status()).sources[0];
    assert.equal(source.draft?.issues[0]?.text, text);
    assert.deepEqual(f.store.read(legacyKey), previous);
    writeFileSync(f.file, JSON.stringify(f.saved));
    assert.deepEqual((await f.status()).sources[0].draft, previous.draft);
    assert.equal(f.calls.length, 1);
});

test('D19 a retired preparation request leaves the previous draft intact even if storage is unavailable for writes', async t => {
    const f = await fixture(t);
    const record = legacyRecord(f);
    f.store.write(legacyKey, record);
    t.mock.method(ScopedStore.prototype, 'write', () => assert.fail('Unexpected write'));
    await assert.rejects(f.start(), /read from the saved summary/);
    assert.deepEqual((await f.status()).sources[0].draft, record.draft);
    assert.deepEqual(f.store.read(legacyKey), record);
    assert.equal(f.calls.length, 1);
});

test('Jira additions preserve the visible Markdown and match only keys at the start of the heading', () => {
    const text = '## DEMO-1 — Related to DEMO-2\n**Jira additions:**\n- First\n- Second';
    assert.deepEqual([...summaryAdditions(text)], [['DEMO-1', '- First\n- Second']]);
});

test('Jira additions under a shared heading are copied to each explicitly listed key', () => {
    const text = '## DEMO-1 / DEMO-2 — Shared\n**Дополнения к Jira:** Keep the existing behavior.';
    assert.deepEqual([...summaryAdditions(text)], [['DEMO-1', 'Keep the existing behavior.'], ['DEMO-2', 'Keep the existing behavior.']]);
});

test('Conflicting blocks and unkeyed sections do not create a Jira draft', () => {
    const text = '## DEMO-1\n**Jira additions:** First\n## DEMO-1\n**Jira additions:** Second\n## Notes\n**Jira additions:** DEMO-2';
    assert.deepEqual([...summaryAdditions(text)], []);
});
