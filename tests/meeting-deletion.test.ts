import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { jiraConnection } from '../src/infrastructure/settings/jira';
import { Controller } from '../src/core/meetings/controller';
import { ScopedStore } from '../src/infrastructure/storage/scoped-store';
import { createApp } from '../src/server/app';
import { composeServices } from '../src/server/composition';

const folder = 'Review_target';
const rule = { days: 1, types: ['audio'], protectAudio: false };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function meetingPaths(id: string) {
    const ai = 'jira-issue-keys-' + hash(id);
    return [
        ['screen-ocr', 'jira-' + hash(id)],
        ...['', '-frames-00', '-frames-7e', '-frames-ff'].map(suffix => ['ai-screen-analysis', ai + suffix]),
        ['jira', 'meeting-issues-' + hash(id)],
        ['jira', 'meeting-issues-' + hash(JSON.stringify([id, 'ai-screen-analysis']))],
        ...['screen-ocr', 'ai-screen-analysis'].map(source => ['jira', 'issue-update-draft-' + hash(JSON.stringify([id, source]))]),
    ].map(([plugin, key]) => ['plugins', plugin, key + '.json']);
}

async function listen(t: TestContext, server: Server) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
}

async function fixture(t: TestContext, withAnalyzer = true, secondId?: string) {
    const root = mkdtempSync(join(tmpdir(), 'meeting-deletion-'));
    const dir = join(root, 'recordings', folder);
    const audio = join(dir, 'audio.webm');
    const secondDir = join(root, 'recordings', 'Another_recording');
    function record(directory: string, id: string, date: string) {
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'audio.webm'), 'old');
        writeFileSync(join(directory, 'session.json'), JSON.stringify({
            id, status: 'completed', createdAt: date, endedAt: date,
            files: [{ id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready', bytes: 3 }],
        }));
    }
    record(dir, 'target', '2021-01-01');
    if (secondId) record(secondDir, secondId, '2021-01-02');
    const store = new ScopedStore(root);
    for (const parts of meetingPaths('target')) store.write(parts, { private: true });
    const analyzer = { active: '', unavailable: false, duringCheck: () => {} };
    const storageAnalyzerOrigin = withAnalyzer ? await listen(t, createServer((req, res) => {
        if (req.url === '/api/automation') {
            analyzer.duringCheck();
            res.end(JSON.stringify({ runs: [] }));
        } else {
            if (analyzer.unavailable) res.statusCode = 503;
            res.end(JSON.stringify({ activeJob: analyzer.active ? { recordingId: analyzer.active } : null }));
        }
    })) : undefined;
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller, {
        storageAnalyzerOrigin,
        aiFetch: async () => assert.fail('Unexpected model request'),
        jiraFetch: async () => assert.fail('Unexpected Jira request'),
    });
    const base = await listen(t, createApp(controller, { publicDir: 'public', services }));
    t.after(async () => { await services.close(); rmSync(root, { recursive: true, force: true }); });
    const request = (path: string, method: string, body: object) => fetch(base + '/api/' + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const remove = () => request('sessions/target', 'DELETE', {});
    const preview = async () => (await request('settings/storage/preview', 'POST', rule)).json();
    const execute = (token: string) => request('settings/storage/cleanup', 'POST', { token });
    return { root, dir, secondDir, audio, store, controller, services, analyzer, remove, preview, execute };
}

test('Analyzer activity by directory or ID blocks DELETE and a previously previewed audio cleanup', async t => {
    const { analyzer, remove, preview, execute, audio, store } = await fixture(t);
    for (const active of [folder, 'target']) {
        analyzer.active = '';
        const plan = await preview();
        assert.equal(plan.files, 1);
        analyzer.active = active;
        assert.equal((await preview()).busyMeetings, 1);
        assert.equal((await remove()).status, 409);
        assert.equal((await execute(plan.token)).status, 409);
        assert.equal(readFileSync(audio, 'utf8'), 'old');
        assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
    }
    analyzer.active = 'other';
    assert.deepEqual(await (await remove()).json(), { status: 'deleted' });
});

test('one unavailable Analyzer endpoint blocks both deletions with 503', async t => {
    const { analyzer, remove, preview, execute, audio } = await fixture(t);
    const plan = await preview();
    analyzer.unavailable = true;
    assert.equal((await execute(plan.token)).status, 503);
    assert.equal((await remove()).status, 503);
    assert.equal(readFileSync(audio, 'utf8'), 'old');
    analyzer.unavailable = false;
    assert.equal((await execute(plan.token)).status, 200);
});

test('DELETE rechecks local activity after waiting for Analyzer', async t => {
    const { analyzer, services, remove, audio } = await fixture(t);
    let running = false;
    t.mock.method(services.transcriptions, 'isRunning', () => running);
    analyzer.duringCheck = () => { running = true; };
    assert.equal((await remove()).status, 409);
    assert.equal(readFileSync(audio, 'utf8'), 'old');
});

for (const mode of ['meeting', 'audio', 'automatic']) {
    test(mode + ' deletion rejects directory replacement during the Analyzer check', async t => {
        const { analyzer, remove, dir, audio, preview, execute, services, store } = await fixture(t);
        const plan = await preview();
        analyzer.duringCheck = () => {
            renameSync(dir, dir + '-original');
            mkdirSync(dir);
            writeFileSync(join(dir, 'session.json'), 'replacement');
            renameSync(join(dir + '-original', 'audio.webm'), audio);
        };
        if (mode === 'meeting') assert.equal((await remove()).status, 409);
        if (mode === 'audio') assert.equal((await (await execute(plan.token)).json()).skippedFiles, 1);
        if (mode === 'automatic') assert.equal((await services.cleanup.automatic(
            { ...rule, types: ['audio'] }, Date.now(), () => true))?.deletedFiles, 0);
        assert.equal(readFileSync(audio, 'utf8'), 'old');
        assert.equal(readFileSync(join(dir, 'session.json'), 'utf8'), 'replacement');
        assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
    });
}

test('DELETE cleans disabled plugin data by exact meeting key, preserving unrelated and independently retained records', async t => {
    const { store, services, remove, dir } = await fixture(t, false);
    assert(services.plugins.catalog().every(plugin => !plugin.enabled));
    const retained = [
        ...meetingPaths('other'),
        ['plugins', 'ai-screen-analysis', 'model-settings.json'],
        ['plugins', 'ai-screen-analysis', 'jira-issue-keys-' + hash('target') + '-frames-ff-extra.json'],
        ['plugins', 'jira', 'project-target.json'],
        ['plugins', 'outgoing-webhooks', 'delivery-' + hash(JSON.stringify(['target', 'v1', 'url'])) + '.json'],
        ['project-answer-history', 'project', 'entry.json'],
    ];
    const marker = { status: 'unconfirmed', meetingIds: ['target', 'other'] };
    for (const parts of retained) store.write(parts, marker);
    assert.equal((await remove()).status, 200);
    assert(!existsSync(dir));
    for (const parts of meetingPaths('target')) assert.equal(store.read(parts), undefined, parts.join('/'));
    for (const parts of retained) assert.deepEqual(store.read(parts), marker);
});

test('unsafe scoped paths block deletion and missing keys allow a safe retry', async t => {
    const { root, dir, remove, store } = await fixture(t, false);
    const keys = meetingPaths('target');
    const invalid = join(root, ...keys.at(-1)!);
    const outside = join(root, 'outside.json');
    writeFileSync(outside, 'keep');
    unlinkSync(invalid);
    symlinkSync(outside, invalid);
    assert.equal((await remove()).status, 503);
    assert(existsSync(dir));
    assert.deepEqual(store.read(keys[0]), { private: true });
    unlinkSync(invalid);
    unlinkSync(join(root, ...keys[0]));
    assert.equal((await remove()).status, 200);
    for (const parts of keys) assert.equal(store.read(parts), undefined);
    assert.equal(readFileSync(outside, 'utf8'), 'keep');
});

test('cleanup repeats after plugin files are gone but the recording folder could not be removed', async t => {
    const { controller, services, dir, store, remove } = await fixture(t, false);
    t.mock.method(controller, 'deleteSession', () => { throw Error('Simulated disk failure'); }, { times: 1 });
    await assert.rejects(services.deleteMeeting('target'), /Simulated disk failure/);
    assert(existsSync(dir));
    for (const parts of meetingPaths('target')) assert.equal(store.read(parts), undefined);
    assert.equal((await remove()).status, 200);
    assert(!existsSync(dir));
    assert.equal((await remove()).status, 404);
});

test('a background Jira draft blocks both deletions until its final write, including cancellation on disable', async t => {
    const { root, services, dir, store, remove, preview } = await fixture(t, false);
    const baseUrl = 'https://example.atlassian.net', email = 'test@example.org';
    jiraConnection(root).save({ baseUrl, email, apiToken: 'fixture' });
    const keys = meetingPaths('target');
    store.write(keys[0], { issueKeys: ['DEMO-1'] });
    store.write(['plugins', 'jira', 'meeting-issues-' + hash('target') + '.json'], {
        scope: hash(JSON.stringify([baseUrl, email, ['DEMO-1']])), unavailable: [],
        issues: [{ key: 'DEMO-1', summary: 'Example', status: null, description: 'Example', url: baseUrl + '/browse/DEMO-1' }],
    });
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ status: 'completed', result: {
        text: 'Example', provider: 'openai', model: 'gpt-4.1', prompt: 'Summarize', createdAt: '2021-01-03', transcriptHash: 'abc',
    } }));
    const provider = services.llm.get('openai');
    t.mock.method(provider, 'availability', () => ({ configured: true }));
    t.mock.method(provider, 'generate', ({ signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    const previewState = await services.plugins.route('jira', 'issue-updates', 'target') as {
        destination: { confirmation: string }; sources: { id: string; formVersion: string }[];
    };
    assert.ok(previewState.destination.confirmation);
    await services.plugins.route('jira', 'issue-updates', 'target', 'POST', async () => ({
        source: 'screen-ocr', formVersion: previewState.sources.find(source => source.id === 'screen-ocr')!.formVersion,
        confirmation: previewState.destination.confirmation,
    }));
    assert.equal((await remove()).status, 409);
    assert.equal((await preview()).busyMeetings, 1);
    await services.plugins.setEnabled('jira', false);
    assert.equal((await remove()).status, 200);
    for (const parts of keys) assert.equal(store.read(parts), undefined);
});

test('manual cleanup stops before the first unlink if Analyzer starts on a later meeting', async t => {
    const { analyzer, preview, execute, audio, secondDir } = await fixture(t, true, 'other');
    const plan = await preview();
    assert.deepEqual(plan.meetings.map((item: { id: string }) => item.id), ['other', 'target']);
    analyzer.active = 'target';
    assert.equal((await execute(plan.token)).status, 409);
    assert.equal(readFileSync(join(secondDir, 'audio.webm'), 'utf8'), 'old');
    assert.equal(readFileSync(audio, 'utf8'), 'old');
});

test('duplicate IDs cannot authorize deletion of either recording or the shared plugin keys', async t => {
    const { remove, preview, audio, secondDir, store } = await fixture(t, false, 'target');
    assert.equal((await remove()).status, 409);
    assert.equal((await preview()).files, 0);
    assert.equal(readFileSync(join(secondDir, 'audio.webm'), 'utf8'), 'old');
    assert.equal(readFileSync(audio, 'utf8'), 'old');
    assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
});

test('D14 conflicting folders are reported separately and never recovered or reconciled by ID', async t => {
    const { root, dir, secondDir } = await fixture(t, false, 'target');
    const original = JSON.stringify({ id: 'target', status: 'recording', createdAt: '2021-01-01', files: [] });
    for (const directory of [dir, secondDir]) {
        writeFileSync(join(directory, 'session.json'), original);
        writeFileSync(join(directory, 'media-cleanup.pending.json'), '[]');
    }
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const base = await listen(t, createApp(controller, { publicDir: 'public' }));
    const response = await (await fetch(base + '/api/sessions')).json();
    assert.deepEqual(response.sessions, []);
    assert.deepEqual(response.conflicts, [{ id: 'target', folders: 2 }]);
    assert.equal((await fetch(base + '/api/sessions/target')).status, 409);
    assert.throws(() => controller.getSessionDirectory('target'), { status: 409 });
    assert.throws(() => controller.deleteSession('target'), { status: 409 });
    for (const directory of [dir, secondDir]) {
        assert.equal(readFileSync(join(directory, 'session.json'), 'utf8'), original);
        assert.equal(readFileSync(join(directory, 'media-cleanup.pending.json'), 'utf8'), '[]');
    }
});
