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
import { composeServices } from '../../src/server/composition';

const summary = 'Task remains open.  Срок — пятница!';
const profile = { name: 'Local', baseUrl: 'https://old.invalid/v1', model: 'old', apiKey: 'fixture-secret' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface PreviewState {
    busy: boolean;
    summaryStale: boolean;
    destination: { endpoint: string; model: string; confirmation?: string };
    sources: { status: string; stale: boolean; draft?: JiraIssueUpdateDraft; error?: string }[];
}

async function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'jira-preview-'));
    const dir = join(root, 'recordings', 'demo');
    mkdirSync(dir, { recursive: true });
    const date = '2026-01-01T10:00:00Z';
    writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'demo', status: 'completed', createdAt: date, files: [] }));
    const transcript = { audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: false,
        model: 'nova-3', createdAt: date, text: summary, segments: [] };
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript }));
    const calls: { url: string; model: string; authorization: string | null }[] = [];
    const model = { reply: async (_signal: AbortSignal) => '{"issues":[]}' };
    const services = composeServices(new Controller(root, () => { throw Error('Unexpected worker'); }), {
        jiraFetch: async () => { throw Error('Unexpected Jira request'); },
        aiFetch: async (url, init) => {
            calls.push({ url: String(url), model: JSON.parse(String(init?.body)).model,
                authorization: new Headers(init?.headers).get('Authorization') });
            const content = calls.length === 1 ? summary : await model.reply(init!.signal!);
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
        },
    });
    t.after(async () => { await services.close(); rmSync(root, { recursive: true, force: true }); });
    await services.ready;
    const { id } = services.compatibleModels.save(undefined, profile);
    services.ai.select(id);
    services.summaries.start('demo', {});
    for (let i = 0; i < 100 && services.summaries.isRunning('demo'); i++) await setImmediate();
    assert.equal(services.summaries.get('demo').result?.text, summary);
    const baseUrl = 'https://demo.atlassian.net', email = 'demo@example.org';
    jiraConnection(root).save({ baseUrl, email, apiToken: 'fixture' });
    const store = new ScopedStore(root);
    store.write(['plugins', 'screen-ocr', 'jira-' + hash('demo') + '.json'], { issueKeys: ['DEMO-1'] });
    const saveIssue = (description: string) => store.write(['plugins', 'jira', 'meeting-issues-' + hash('demo') + '.json'], {
        scope: hash(JSON.stringify([baseUrl, email, ['DEMO-1']])), unavailable: [],
        issues: [{ key: 'DEMO-1', summary: 'Task', status: 'Open', description, url: baseUrl + '/browse/DEMO-1' }],
    });
    saveIssue('First version');
    await services.plugins.setEnabled('jira', true);
    const status = () => services.plugins.route('jira', 'issue-updates', 'demo') as Promise<PreviewState>;
    const start = (confirmation?: string) => services.plugins.route('jira', 'issue-updates', 'demo', 'POST',
        async () => ({ source: 'screen-ocr', ...(confirmation && { confirmation }) }));
    const file = join(dir, 'summary.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const update = (patch: Partial<typeof profile>) => services.compatibleModels.save(id, { ...profile, ...patch });
    return { status, start, calls, saved, file, update, services, model, dir, saveIssue, store };
}

for (const change of ['address', 'model', 'legacy']) {
    test('D07 requires current recipient confirmation after ' + change, async t => {
        const f = await fixture(t);
        if (change === 'legacy') {
            delete f.saved.result.connectionRevision;
            writeFileSync(f.file, JSON.stringify(f.saved));
        } else f.update(change === 'address' ? { baseUrl: 'https://new.invalid' } : { model: 'new' });
        await assert.rejects(f.start(), /confirm/i);
        const { destination } = await f.status();
        assert.equal(destination.endpoint, (change === 'address' ? 'https://new.invalid' : profile.baseUrl) + '/chat/completions');
        assert.equal(destination.model, change === 'model' ? 'new' : 'old');
        assert.ok(destination.confirmation);
        f.update({ baseUrl: 'https://third.invalid', model: 'third' });
        await assert.rejects(f.start(destination.confirmation), /confirm/i);
        assert.equal(f.calls.length, 1);
        await f.start((await f.status()).destination.confirmation);
        assert.equal(f.calls.length, 2);
        assert.equal(f.calls[1].url, 'https://third.invalid/chat/completions');
        assert.equal(f.calls[1].model, 'third');
    });
}

test('D07 restoring the same URL after a change still requires the new connection revision', async t => {
    const f = await fixture(t);
    f.update({ baseUrl: 'https://other.invalid' });
    f.update({ baseUrl: profile.baseUrl });
    await assert.rejects(f.start(), /confirm/i);
    const { destination } = await f.status();
    assert.ok(destination.confirmation);
    writeFileSync(f.file, JSON.stringify({ ...f.saved, result: { ...f.saved.result, text: 'Replacement' } }));
    await assert.rejects(f.start(destination.confirmation), /confirm/i);
    assert.equal(f.calls.length, 1);
});

test('D07 rotating only the token preserves the summary revision and uses the new credential', async t => {
    const f = await fixture(t);
    f.update({ apiKey: 'rotated-secret' });
    assert.ok(f.saved.result.connectionRevision);
    const state = await f.status();
    assert.equal(state.destination.confirmation, undefined);
    assert.doesNotMatch(JSON.stringify([state, f.saved]), /fixture-secret|rotated-secret/);
    await f.start();
    assert.equal(f.calls[1].authorization, 'Bearer rotated-secret');
});

type PreviewFixture = Awaited<ReturnType<typeof fixture>>;
const proposal = (evidence: string, issueKey = 'DEMO-1') =>
    JSON.stringify({ issues: [{ issueKey, text: 'Task completed', evidence }] });
async function finish(f: PreviewFixture) {
    for (let attempt = 0; attempt < 100; attempt++) {
        const state = await f.status();
        if (!state.busy) return state.sources[0];
        await setImmediate();
    }
    throw Error('Preview did not finish');
}

for (const [label, evidence, key] of [
    ['empty', ''], ['spaces', '  '], ['period', '.'], ['dash', ' — '],
    ['non-verbatim', ' Task remains open.'], ['foreign key', 'Task remains open.', 'OTHER-9'],
]) {
    test('D19 rejects ' + label + ' evidence or issue', async t => {
        const f = await fixture(t);
        f.model.reply = async () => proposal(evidence, key);
        await f.start();
        const source = await finish(f);
        assert.equal(source.status, 'failed');
        assert.equal(source.draft, undefined);
        assert.match(source.error ?? '', /invalid Jira updates/);
    });
}

test('D19 retains the verbatim quote and flags outdated transcript, summary and cached issues', async t => {
    const f = await fixture(t);
    const evidence = '  Срок — пятница!';
    f.model.reply = async () => proposal(evidence);
    await f.start();
    const source = await finish(f);
    assert.ok(source.draft);
    assert.deepEqual(source.draft.issues, [{ issueKey: 'DEMO-1', text: 'Task completed', evidence }]);
    assert.equal(source.stale, false);
    await f.services.plugins.setEnabled('jira', false);
    await f.services.plugins.setEnabled('jira', true);
    assert.deepEqual((await f.status()).sources[0].draft, source.draft);
    const path = join(f.dir, 'transcription.json');
    const original = readFileSync(path, 'utf8');
    const next = JSON.parse(original);
    next.transcript.text = 'Different discussion';
    writeFileSync(path, JSON.stringify(next));
    assert.equal((await f.status()).summaryStale, true);
    writeFileSync(path, original);
    assert.equal((await f.status()).summaryStale, false);
    writeFileSync(f.file, JSON.stringify({ ...f.saved, result: { ...f.saved.result, text: 'Changed' } }));
    const stale = (await f.status()).sources[0];
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.draft, source.draft);
    writeFileSync(f.file, JSON.stringify(f.saved));
    f.saveIssue('Revised description');
    assert.equal((await f.status()).sources[0].stale, true);
    assert.equal(f.calls.length, 2);
    await f.start();
    assert.equal((await finish(f)).stale, false);
    assert.equal(f.calls.length, 3);
});

test('D19 discards results if the Jira snapshot changes during generation', async t => {
    const f = await fixture(t);
    f.model.reply = async () => {
        f.saveIssue('Changed while preparing');
        return proposal('Task remains open.');
    };
    await f.start();
    assert.equal((await finish(f)).draft, undefined);
    f.saveIssue('First version');
    assert.equal((await finish(f)).status, 'failed');
});

test('D19 disabling Jira aborts generation without publishing or saving a draft', async t => {
    const f = await fixture(t);
    let aborted = false;
    f.model.reply = signal => new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted = true;
        reject(signal.reason);
    }));
    await f.start();
    await f.services.plugins.setEnabled('jira', false);
    assert.ok(aborted);
    await f.services.plugins.setEnabled('jira', true);
    const source = await finish(f);
    assert.equal(source.status, 'failed');
    assert.equal(source.draft, undefined);
    assert.equal(f.calls.length, 2);
});

test('D19 a legacy draft remains readable without inventing a quote or regenerating it', async t => {
    const f = await fixture(t);
    const createdAt = f.saved.result.createdAt;
    const issues = [{ key: 'DEMO-1', summary: 'Task', status: 'Open', description: 'First version',
        url: 'https://demo.atlassian.net/browse/DEMO-1' }];
    const version = hash(JSON.stringify([{ text: summary, createdAt }, { issues, unavailable: [] }]));
    const draft = { meetingId: 'demo', summaryCreatedAt: createdAt, issues: [{ issueKey: 'DEMO-1', text: 'Legacy' }] };
    const path = ['plugins', 'jira', 'issue-update-draft-' + hash(JSON.stringify(['demo', 'screen-ocr'])) + '.json'];
    const record = { version, status: 'completed', draft };
    f.store.write(path, record);
    const source = (await f.status()).sources[0];
    assert.equal(source.stale, false);
    assert.deepEqual(source.draft, draft);
    await f.start();
    assert.deepEqual(f.store.read(path), record);
    assert.equal(f.calls.length, 1);
});
