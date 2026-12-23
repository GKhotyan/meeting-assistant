import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { jiraConnection } from '../src/infrastructure/settings/jira';
import { Controller } from '../src/core/meetings/controller';
import { ScopedStore } from '../src/infrastructure/storage/scoped-store';
import { createApp } from '../src/server/app';
import { composeServices } from '../src/server/composition';
import { transcriptFingerprint } from '../src/core/summary/source';
import { DEFAULT_SUMMARY_PROMPT } from '../src/core/summary/prompt';

const folder = 'Review_target';
const rule = { days: 1, types: ['audio'], protectAudio: false };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function meetingPaths(id: string) {
    const ai = 'jira-issue-keys-' + hash(id);
    return [
        ['screen-ocr', 'jira-' + hash(id)],
        ...['', '-summary-skip', '-frames-00', '-frames-7e', '-frames-ff'].map(suffix => ['ai-screen-analysis', ai + suffix]),
        ['jira', 'meeting-issues-' + hash(id)],
        ['jira', 'meeting-issues-' + hash(JSON.stringify([id, 'ai-screen-analysis']))],
        ['jira', 'meeting-issues-' + hash(JSON.stringify([id, 'transcript']))],
        ...['screen-ocr', 'ai-screen-analysis', 'transcript'].map(source => ['jira', 'issue-update-draft-' + hash(JSON.stringify([id, source]))]),
    ].map(([plugin, key]) => ['plugins', plugin, key + '.json']);
}

async function listen(t: TestContext, server: Server) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
}

async function fixture(t: TestContext, secondId?: string, jiraFetch: typeof fetch = async () => assert.fail('Unexpected Jira request')) {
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
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller, {
        aiFetch: async () => assert.fail('Unexpected model request'),
        jiraFetch,
    });
    const base = await listen(t, createApp(controller, { publicDir: 'public', services }));
    t.after(async () => { await services.close(); rmSync(root, { recursive: true, force: true }); });
    const request = (path: string, method: string, body: object) => fetch(base + '/api/' + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const remove = () => request('sessions/target', 'DELETE', {});
    const previewResponse = () => request('settings/storage/preview', 'POST', rule);
    const preview = async () => (await previewResponse()).json();
    const execute = (token: string) => request('settings/storage/cleanup', 'POST', { token });
    return { root, dir, secondDir, audio, store, controller, services, remove, preview, execute };
}

// Pause at the first successful directory check and change local state before returning it.
function afterDirectoryCheck(t: TestContext, controller: Controller, change: () => void) {
    const directory = controller.deletionDirectory.bind(controller);
    t.mock.method(controller, 'deletionDirectory', (id: string) => {
        const path = directory(id);
        change();
        return path;
    }, { times: 1 });
}

test('DELETE rechecks local activity after validating the recording directory', async t => {
    const { controller, services, remove, audio, store } = await fixture(t);
    let running = false;
    t.mock.method(services.transcriptions, 'isRunning', () => running);
    afterDirectoryCheck(t, controller, () => { running = true; });
    assert.equal((await remove()).status, 409);
    assert.equal(readFileSync(audio, 'utf8'), 'old');
    assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
});

function beforeDeletionValidation(t: TestContext, controller: Controller, mode: string, change: () => void) {
    if (mode !== 'audio') {
        afterDirectoryCheck(t, controller, change);
        return;
    }
    const session = controller.getSession.bind(controller);
    t.mock.method(controller, 'getSession', (id: string) => {
        change();
        return session(id);
    }, { times: 1 });
}

for (const mode of ['meeting', 'audio', 'automatic']) {
    test(mode + ' deletion rejects a different session inside the indexed folder before the final validation', async t => {
        const { controller, remove, dir, audio, preview, execute, services, store } = await fixture(t);
        const plan = await preview();
        const manifest = join(dir, 'session.json');
        const replacement = JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), id: 'replacement' });
        beforeDeletionValidation(t, controller, mode, () => {
            writeFileSync(manifest, replacement);
            // Keep the previewed file identity for execute, so only the manifest can protect it.
            if (mode === 'meeting') writeFileSync(audio, 'new');
        });
        if (mode === 'meeting') assert.equal((await remove()).status, 409);
        if (mode === 'audio') assert.equal((await (await execute(plan.token)).json()).skippedFiles, 1);
        if (mode === 'automatic') assert.equal((await services.cleanup.automatic(
            { ...rule, types: ['audio'] }, Date.now(), () => true))?.deletedFiles, 0);
        assert.equal((await preview()).files, 0);
        assert.equal(readFileSync(audio, 'utf8'), mode === 'meeting' ? 'new' : 'old');
        assert.equal(readFileSync(manifest, 'utf8'), replacement);
        assert(!existsSync(join(dir, 'media-cleanup.pending.json')));
        for (const parts of meetingPaths('target')) assert.deepEqual(store.read(parts), { private: true });
    });

    test(mode + ' deletion rejects directory replacement before the final validation', async t => {
        const { controller, remove, dir, audio, preview, execute, services, store } = await fixture(t);
        const plan = await preview();
        beforeDeletionValidation(t, controller, mode, () => {
            renameSync(dir, dir + '-original');
            mkdirSync(dir);
            renameSync(join(dir + '-original', 'session.json'), join(dir, 'session.json'));
            renameSync(join(dir + '-original', 'audio.webm'), audio);
        });
        if (mode === 'meeting') assert.equal((await remove()).status, 409);
        if (mode === 'audio') assert.equal((await (await execute(plan.token)).json()).skippedFiles, 1);
        if (mode === 'automatic') assert.equal((await services.cleanup.automatic(
            { ...rule, types: ['audio'] }, Date.now(), () => true))?.deletedFiles, 0);
        assert.equal(readFileSync(audio, 'utf8'), 'old');
        assert.equal(JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8')).id, 'target');
        assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
    });
}

for (const change of ['activity', 'manifest']) {
    test('cleanup rechecks ' + change + ' after preparing the journal and before unlink', async t => {
        const { controller, services, preview, execute, dir, audio } = await fixture(t);
        const plan = await preview();
        const manifest = join(dir, 'session.json');
        const original = readFileSync(manifest, 'utf8');
        const expected = change === 'manifest' ? original.replace('target', 'replacement') : original;
        const prepare = controller.prepareMediaCleanup.bind(controller);
        t.mock.method(controller, 'prepareMediaCleanup', (id: string, ids: string[]) => {
            prepare(id, ids);
            if (change === 'activity') t.mock.method(services.transcriptions, 'isRunning', () => true);
            else writeFileSync(manifest, expected);
        });
        const result = await (await execute(plan.token)).json();
        assert.equal(result.deletedFiles, 0);
        assert.equal(result.skippedFiles, 1);
        assert.equal(readFileSync(audio, 'utf8'), 'old');
        assert.equal(readFileSync(manifest, 'utf8'), expected);
    });
}

test('missing, corrupt or linked session manifests cannot authorize deletion or be repaired by cleanup', async t => {
    const { root, dir, remove, preview, store, audio } = await fixture(t);
    const manifest = join(dir, 'session.json');
    const original = join(root, 'original.json');
    renameSync(manifest, original);
    for (const kind of ['missing', 'invalid', 'no-id', 'symlink', 'hardlink', 'directory']) {
        if (kind === 'invalid') writeFileSync(manifest, '{');
        if (kind === 'no-id') writeFileSync(manifest, '{}');
        if (kind === 'symlink') symlinkSync(original, manifest);
        if (kind === 'hardlink') linkSync(original, manifest);
        if (kind === 'directory') mkdirSync(manifest);
        assert.equal((await remove()).status, 409, kind);
        assert.equal((await preview()).files, 0, kind);
        assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
        assert.equal(readFileSync(audio, 'utf8'), 'old');
        if (kind === 'missing') assert(!existsSync(manifest));
        else {
            if (kind === 'symlink') assert(lstatSync(manifest).isSymbolicLink());
            rmSync(manifest, { recursive: true });
        }
    }
});

test('DELETE cleans disabled plugin data by exact meeting key, preserving unrelated and independently retained records', async t => {
    const { store, services, remove, dir } = await fixture(t);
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
    const { root, dir, remove, store } = await fixture(t);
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
    const { controller, services, dir, store, remove } = await fixture(t);
    t.mock.method(controller, 'deleteSession', () => { throw Error('Simulated disk failure'); }, { times: 1 });
    await assert.rejects(services.deleteMeeting('target'), /Simulated disk failure/);
    assert(existsSync(dir));
    for (const parts of meetingPaths('target')) assert.equal(store.read(parts), undefined);
    assert.equal((await remove()).status, 200);
    assert(!existsSync(dir));
    assert.equal((await remove()).status, 404);
});

test('an active Jira publication blocks both deletions, including cancellation on disable', async t => {
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const jiraFetch: typeof fetch = async (_, options) => {
        assert.notEqual(options?.method, 'PUT');
        const signal = options!.signal!;
        entered();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    };
    const { root, services, dir, store, remove, preview, audio } = await fixture(t, undefined, jiraFetch);
    const baseUrl = 'https://example.atlassian.net', email = 'test@example.org';
    jiraConnection(root).save({ baseUrl, email, apiToken: 'fixture' });
    const keys = meetingPaths('target');
    store.write(keys[0], { issueKeys: ['DEMO-1'] });
    store.write(['plugins', 'jira', 'meeting-issues-' + hash('target') + '.json'], {
        scope: hash(JSON.stringify([baseUrl, email, ['DEMO-1']])), unavailable: [],
        issues: [{ key: 'DEMO-1', summary: 'Example', status: null, description: 'Example', url: baseUrl + '/browse/DEMO-1' }],
    });
    const transcript = { audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: false,
        model: 'nova-3', createdAt: '2021-01-03', text: 'Example', segments: [] };
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript }));
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ status: 'completed', result: {
        text: '## DEMO-1\n**Jira additions:**\nExample', provider: 'openai', model: 'gpt-4.1',
        prompt: DEFAULT_SUMMARY_PROMPT, createdAt: '2021-01-03', transcriptHash: transcriptFingerprint(transcript),
    } }));
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    const previewState = await services.plugins.route('jira', 'issue-updates', 'target') as {
        sources: { id: string; publish?: { formVersion: string }[] }[];
    };
    const formVersion = previewState.sources.find(source => source.id === 'screen-ocr')?.publish?.[0]?.formVersion;
    assert.ok(formVersion);
    const publication = assert.rejects(services.plugins.route('jira', 'publish-issue-update', 'target', 'POST', async () => ({
        source: 'screen-ocr', issueKey: 'DEMO-1', formVersion,
    })));
    await reading;
    assert.equal((await remove()).status, 409);
    assert.equal((await preview()).busyMeetings, 1);
    const automatic = await services.cleanup.automatic({ ...rule, types: ['audio'] }, Date.now(), () => true);
    assert.equal(automatic?.busyMeetings, 1);
    assert.equal(automatic?.deletedFiles, 0);
    assert.equal(readFileSync(audio, 'utf8'), 'old');
    await services.plugins.setEnabled('jira', false);
    await publication;
    assert.equal((await remove()).status, 200);
    for (const parts of keys) assert.equal(store.read(parts), undefined);
});

test('manual cleanup stops before the first unlink if processing starts on a later meeting', async t => {
    const { services, preview, execute, remove, audio, secondDir } = await fixture(t, 'other');
    const plan = await preview();
    assert.deepEqual(plan.meetings.map((item: { id: string }) => item.id), ['other', 'target']);
    t.mock.method(services.transcriptions, 'isRunning', (id: string) => id === 'target');
    assert.equal((await preview()).busyMeetings, 1);
    assert.equal((await remove()).status, 409);
    assert.equal((await execute(plan.token)).status, 409);
    assert.equal(readFileSync(join(secondDir, 'audio.webm'), 'utf8'), 'old');
    assert.equal(readFileSync(audio, 'utf8'), 'old');
});

test('duplicate IDs cannot authorize deletion of either recording or the shared plugin keys', async t => {
    const { remove, preview, audio, secondDir, store } = await fixture(t, 'target');
    assert.equal((await remove()).status, 409);
    assert.equal((await preview()).files, 0);
    assert.equal(readFileSync(join(secondDir, 'audio.webm'), 'utf8'), 'old');
    assert.equal(readFileSync(audio, 'utf8'), 'old');
    assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
});

test('D14 conflicting folders are reported separately and never recovered or reconciled by ID', async t => {
    const { root, dir, secondDir } = await fixture(t, 'target');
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

const temporarySuffix = '.65fdb55e-1572-4e42-8701-4e172ec6c170.tmp';
test('D06 restart removes only exact UUIDv4 remnants of registered meeting keys', async t => {
    const { root, services, store } = await fixture(t, 'neighbor');
    await services.close();
    const paths = meetingPaths('target').map(parts => join(root, ...parts));
    const selected = paths.map(path => path + temporarySuffix);
    const jira = paths[5];
    unlinkSync(jira);
    const preserved = [
        jira + '.invalid.tmp', jira + temporarySuffix.replace('-4e42', '-1e42'),
        jira + temporarySuffix.replace('-8701', '-0701'), jira + temporarySuffix + '.bak',
        jira + '.other' + temporarySuffix, join(root, ...meetingPaths('neighbor')[5]) + temporarySuffix,
        join(root, 'plugins/jira/project-link.json') + temporarySuffix,
        join(root, 'project-answer-history/demo/answer.json'),
        join(root, 'plugins/outgoing-webhooks/delivery-' + hash('target') + '.json'),
    ];
    preserved.push(preserved.at(-1)! + temporarySuffix);
    for (const file of [...selected, ...preserved]) {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, 'unconfirmed');
    }
    const restarted = composeServices(new Controller(root, () => assert.fail()));
    try {
        await restarted.ready;
        await restarted.deleteMeeting('target');
        for (const path of selected) assert.equal(existsSync(path), false, path);
        for (const path of preserved) assert.equal(readFileSync(path, 'utf8'), 'unconfirmed');
        assert.equal(store.read(meetingPaths('target')[0]), undefined);
    } finally { await restarted.close(); }
});

for (const kind of ['symlink', 'hardlink', 'directory']) {
    test('D06 rejects ' + kind + ' in temporary selection before any unlink', async t => {
        const { root, audio, remove, store } = await fixture(t);
        const tmp = join(root, ...meetingPaths('target').at(-1)!) + temporarySuffix;
        if (kind === 'directory') mkdirSync(tmp);
        else if (kind === 'symlink') symlinkSync(audio, tmp);
        else linkSync(audio, tmp);
        assert.equal((await remove()).status, 503);
        assert.deepEqual(store.read(meetingPaths('target')[0]), { private: true });
        assert.equal(readFileSync(audio, 'utf8'), 'old');
    });
}
