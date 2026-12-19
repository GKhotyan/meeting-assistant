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
import { createApp } from '../../src/server/app';
import { composeServices } from '../../src/server/composition';

const summary = 'Task remains open.  Срок — пятница!';
const profile = { name: 'Local', baseUrl: 'https://old.invalid/v1', model: 'old', apiKey: 'fixture-secret' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface PreviewState {
    busy: boolean;
    summaryStale: boolean;
    destination: { endpoint: string; model: string; confirmation?: string };
    sources: { id: string; formVersion: string; status: string; stale: boolean; draft?: JiraIssueUpdateDraft; error?: string }[];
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
    const calls: { url: string; model: string; body: string; authorization: string | null }[] = [];
    const model = { reply: async (_signal: AbortSignal) => '{"issues":[]}' };
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller, {
        jiraFetch: async () => { throw Error('Unexpected Jira request'); },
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
    const saveIssue = (description: string) => store.write(['plugins', 'jira', 'meeting-issues-' + hash('demo') + '.json'], {
        scope: hash(JSON.stringify([baseUrl, email, ['DEMO-1']])), unavailable: [],
        issues: [{ key: 'DEMO-1', summary: 'Task', status: 'Open', description, url: baseUrl + '/browse/DEMO-1' }],
    });
    saveIssue('First version');
    await services.plugins.setEnabled('jira', true);
    const status = () => services.plugins.route('jira', 'issue-updates', 'demo') as Promise<PreviewState>;
    const submit = (formVersion: unknown, confirmation?: string, source = 'screen-ocr') =>
        services.plugins.route('jira', 'issue-updates', 'demo', 'POST', async () => ({ source, formVersion, confirmation }));
    const start = async (confirmation?: string) => submit((await status()).sources[0].formVersion, confirmation);
    const file = join(dir, 'summary.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const update = (patch: Partial<typeof profile>) => services.compatibleModels.save(id, { ...profile, ...patch });
    return { id, controller, status, start, submit, calls, saved, file, update, services, model, dir, saveIssue, store };
}

test('D07 two tabs cannot send newly fetched Jira details to a replacement summary destination', async t => {
    const f = await fixture(t);
    const server = createApp(f.controller, { publicDir: 'public', services: f.services });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert(address && typeof address === 'object');
    const base = 'http://127.0.0.1:' + address.port + '/api/';
    const path = 'plugins/jira/issue-updates?meetingId=demo';
    const send = (path: string, method: string, data: object) => fetch(base + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });

    // Tab A keeps its original form open while tab B replaces both inputs.
    const original: PreviewState = await (await fetch(base + path)).json();
    assert.equal(original.destination.endpoint, 'https://old.invalid/v1/chat/completions');
    assert.equal(original.destination.confirmation, undefined);
    const formVersion = original.sources[0].formVersion;
    assert.equal((await send('settings/ai/compatible-models/' + f.id, 'PUT',
        { ...profile, baseUrl: 'https://new.invalid', model: 'new' })).status, 200);
    f.model.reply = async () => 'Replacement summary';
    assert.equal((await send('sessions/demo/summary', 'POST', { regenerate: true, formVersion: (await f.services.summaries.form('demo')).formVersion })).status, 202);
    for (let i = 0; i < 100 && f.services.summaries.isRunning('demo'); i++) await setImmediate();
    assert.equal(f.services.summaries.get('demo').result?.text, 'Replacement summary');
    const marker = 'JIRA-DETAIL-ONLY-IN-TAB-B';
    f.saveIssue(marker);
    f.model.reply = async () => '{"issues":[]}';
    const current = await f.status();
    assert.equal(current.destination.confirmation, undefined);
    assert.deepEqual(f.calls.map(({ url, model }) => [url, model]), [
        ['https://old.invalid/v1/chat/completions', 'old'], ['https://new.invalid/chat/completions', 'new'],
    ]);

    for (const body of [{ source: 'screen-ocr' }, { source: 'screen-ocr', formVersion }]) {
        const response = await send(path, 'POST', body);
        assert.equal(f.calls.length, 2);
        assert.equal(response.status, 409);
        assert.match((await response.json()).error, /refresh|reload/i);
        assert.equal((await f.status()).sources[0].status, 'idle');
    }
    assert.ok(formVersion);
    assert.notEqual(current.sources[0].formVersion, formVersion);
    assert.equal((await send(path, 'POST', { source: 'screen-ocr', formVersion: current.sources[0].formVersion })).status, 200);
    assert.equal((await finish(f)).status, 'completed');
    assert.deepEqual(f.calls.map(c => c.body.includes(marker)), [false, false, true]);
});

const refreshConflict = { status: 409, message: /refresh|reload/i };

test('D07 identical Jira snapshots from different sources cannot share a form version', async t => {
    const f = await fixture(t);
    const other = 'ai-screen-analysis';
    f.store.write(['plugins', other, 'jira-issue-keys-' + hash('demo') + '.json'], {
        status: 'completed', result: { detections: [{ issueKey: 'DEMO-1' }] },
    });
    const snapshot = f.store.read(['plugins', 'jira', 'meeting-issues-' + hash('demo') + '.json']);
    f.store.write(['plugins', 'jira', 'meeting-issues-' + hash(JSON.stringify(['demo', other])) + '.json'], snapshot);
    const { sources } = await f.status();
    const ocr = sources.find(source => source.id === 'screen-ocr');
    const ai = sources.find(source => source.id === other);
    assert.ok(ocr?.formVersion && ai?.formVersion);
    await assert.rejects(f.submit(ocr.formVersion, undefined, other), refreshConflict);
    assert.equal(f.calls.length, 1);
    await f.submit(ai.formVersion, undefined, other);
    assert.equal(f.calls.length, 2);
});

test('D07 version covers the saved summary, issue contents and connection independently', async t => {
    const f = await fixture(t);
    const original = (await f.status()).sources[0].formVersion;
    for (const invalid of [undefined, null, '', 42, 'invalid'])
        await assert.rejects(f.submit(invalid), refreshConflict);
    f.saveIssue('A different description');
    await assert.rejects(f.submit(original), refreshConflict);
    f.saveIssue('First version');
    writeFileSync(f.file, JSON.stringify({ ...f.saved, result: { ...f.saved.result, transcriptHash: 'replacement' } }));
    await assert.rejects(f.submit(original), refreshConflict);
    writeFileSync(f.file, JSON.stringify(f.saved));
    f.update({ baseUrl: 'https://other.invalid' });
    f.update({ baseUrl: profile.baseUrl });
    const { destination } = await f.status();
    assert.ok(destination.confirmation);
    await assert.rejects(f.submit(original, destination.confirmation), refreshConflict);
    assert.equal(f.calls.length, 1);
    assert.equal((await f.status()).sources[0].status, 'idle');
});

for (const change of ['issues', 'recipient']) {
    test('D07 rechecks the form after saving running when changing ' + change, async t => {
        const f = await fixture(t);
        const write = ScopedStore.prototype.write;
        let changed = false;
        t.mock.method(ScopedStore.prototype, 'write', function (this: ScopedStore, parts: string[], value: { status?: string }) {
            write.call(this, parts, value);
            if (value.status !== 'running' || !parts[2]?.startsWith('issue-update-draft-')) return;
            changed = true;
            if (change === 'issues') f.saveIssue('Changed before dispatch');
            else f.update({ model: 'new' });
        });
        await assert.rejects(f.start(), refreshConflict);
        assert.equal(changed, true);
        assert.equal(f.calls.length, 1);
        assert.equal((await f.status()).busy, false);
    });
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
    const version = (await f.status()).sources[0].formVersion;
    f.update({ apiKey: 'rotated-secret' });
    assert.ok(f.saved.result.connectionRevision);
    const state = await f.status();
    assert.equal(state.destination.confirmation, undefined);
    assert.doesNotMatch(JSON.stringify([state, f.saved]), /fixture-secret|rotated-secret/);
    await f.submit(version);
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
    await assert.rejects(f.submit(undefined), refreshConflict);
    await f.start();
    assert.deepEqual(f.store.read(path), record);
    assert.equal(f.calls.length, 1);
});

async function replacement(t: TestContext) {
    const f = await fixture(t);
    f.model.reply = async () => proposal('Task remains open.');
    await f.start();
    const { draft } = await finish(f);
    assert.ok(draft);
    f.saveIssue('Second version');
    assert.equal((await f.status()).sources[0].stale, true);
    return { ...f, draft };
}

for (const failure of ['invalid quote', 'model error', 'changed input', 'completed write', 'all final writes', 'disable']) {
    test('D19 preserves the last successful draft across ' + failure + ' and input rollback', async t => {
        const f = await replacement(t);
        f.model.reply = async signal => {
            if (failure === 'model error') throw Error('private upstream error');
            if (failure === 'disable') return new Promise<string>((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason)));
            if (failure === 'changed input') f.saveIssue('Third version');
            return proposal(failure === 'invalid quote' ? '.' : 'Срок — пятница!');
        };
        if (failure === 'completed write' || failure === 'all final writes') {
            const write = ScopedStore.prototype.write;
            t.mock.method(ScopedStore.prototype, 'write', function (this: ScopedStore, parts: string[], value: { status?: string }) {
                if (parts[2]?.startsWith('issue-update-draft-') &&
                    (value.status === 'completed' || (failure === 'all final writes' && value.status === 'failed')))
                    throw Error('disk full');
                write.call(this, parts, value);
            });
        }
        await f.start();
        if (failure === 'disable') {
            await f.services.plugins.setEnabled('jira', false);
            await f.services.plugins.setEnabled('jira', true);
        }
        await finish(f);
        f.saveIssue('Second version');
        const failed = (await f.status()).sources[0];
        assert.equal(failed.status, 'failed');
        assert.ok(failed.error);
        assert.equal(failed.stale, true);
        assert.deepEqual(failed.draft, f.draft);
        f.saveIssue('First version');
        const restored = (await f.status()).sources[0];
        assert.equal(restored.status, 'completed');
        assert.equal(restored.stale, false);
        assert.deepEqual(restored.draft, f.draft);
        await f.start();
        assert.equal(f.calls.length, 3);
    });
}

test('D19 replaces the previous draft only when a validated replacement has been saved', async t => {
    const f = await replacement(t);
    f.model.reply = async () => proposal('.');
    await f.start();
    await finish(f);
    let resolve!: (value: string) => void;
    const pending = new Promise<string>(done => { resolve = done; });
    f.model.reply = () => pending;
    await f.start();
    const running = (await f.status()).sources[0];
    resolve(proposal('Срок — пятница!'));
    const next = await finish(f);
    assert.equal(running.status, 'running');
    assert.equal(running.stale, true);
    assert.deepEqual(running.draft, f.draft);
    assert.equal(next.status, 'completed');
    assert.equal(next.stale, false);
    assert.equal(next.draft?.issues[0].evidence, 'Срок — пятница!');
    f.saveIssue('First version');
    const stale = (await f.status()).sources[0];
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.draft, next.draft);
});

for (const interrupted of [false, true]) {
    test('D19 restart after ' + (interrupted ? 'a persisted running marker' : 'server shutdown') + ' retains the draft without retry', async t => {
        const f = await replacement(t);
        f.model.reply = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        await f.start();
        const key = ['plugins', 'jira', 'issue-update-draft-' + hash(JSON.stringify(['demo', 'screen-ocr'])) + '.json'];
        const running = f.store.read(key) as { status: string };
        assert.equal(running.status, 'running');
        await f.services.close();
        // Simulate process loss before the shutdown handler could persist its failure.
        if (interrupted) f.store.write(key, running);
        const before = f.store.read(key);
        let requests = 0;
        const unexpected = async () => { requests++; throw Error('Unexpected request'); };
        const controller = new Controller(f.controller.root, () => { throw Error('Unexpected worker'); });
        const restarted = composeServices(controller, { aiFetch: unexpected, jiraFetch: unexpected });
        t.after(() => restarted.close());
        await restarted.ready;
        const read = async () => (await restarted.plugins.route('jira', 'issue-updates', 'demo') as PreviewState).sources[0];
        const source = await read();
        assert.equal(source.status, 'failed');
        if (interrupted) assert.match(source.error ?? '', /interrupted/);
        assert.equal(source.stale, true);
        assert.deepEqual(source.draft, f.draft);
        f.saveIssue('First version');
        assert.equal((await read()).status, 'completed');
        assert.deepEqual(f.store.read(key), before);
        assert.equal(requests, 0);
        assert.equal(f.calls.length, 3);
    });
}

test('D19 a failed running write keeps the successful record intact and makes no model request', async t => {
    const f = await replacement(t);
    const key = ['plugins', 'jira', 'issue-update-draft-' + hash(JSON.stringify(['demo', 'screen-ocr'])) + '.json'];
    const before = f.store.read(key);
    const write = ScopedStore.prototype.write;
    t.mock.method(ScopedStore.prototype, 'write', function (this: ScopedStore, parts: string[], value: unknown) {
        if (parts[2] === key[2]) throw Error('disk full');
        write.call(this, parts, value);
    });
    await assert.rejects(f.start(), { status: 502 });
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.store.read(key), before);
    assert.deepEqual((await f.status()).sources[0].draft, f.draft);
});
