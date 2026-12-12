import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../src/core/meetings/controller';
import { analyzerActivity } from '../src/server/analyzer-activity';
import { StorageSettings } from '../src/server/storage-settings';
import { ScopedStore } from '../src/infrastructure/storage/scoped-store';
import { MediaCleanup, type CleanupRule } from '../src/core/recording/cleanup';
import { composeServices } from '../src/server/composition';

test('protected cleanup rechecks the saved summary source, including speaker turns, before deleting audio', async t => {
    const root = mkdtempSync(join(tmpdir(), 'cleanup-source-'));
    const directory = join(root, 'recordings', 'fixture');
    mkdirSync(directory, { recursive: true });
    const audio = join(directory, 'audio.webm');
    writeFileSync(audio, 'old');
    const file = { id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready', startedAtMs: 1, bytes: 3 };
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
        id: 'fixture', meetingName: 'Fixture', status: 'completed', files: [file],
        createdAt: '2021-01-01T00:00:00Z', endedAt: '2021-01-02T00:00:00Z',
    }));
    const services = composeServices(new Controller(root, () => { throw Error('Unexpected worker'); }));
    t.after(async () => { await services.close(); rmSync(root, { recursive: true, force: true }); });
    const rule: CleanupRule = { days: 30, types: ['audio'], protectAudio: true };
    const transcript = {
        audioFileId: file.id, audioFile: file.name, model: 'nova-3', language: 'en', createdAt: '2021-01-03',
        text: 'Ready', diarize: true, segments: [{ start: 0, end: 1, speaker: 0, text: 'Ready' }],
    };
    const path = join(directory, 'transcription.json');
    const save = (changes: object, status = 'completed') =>
        writeFileSync(path, JSON.stringify({ status, transcript: { ...transcript, ...changes } }));
    save({ audioFileId: undefined }, 'interrupted');
    const preview = await services.cleanup.preview(rule);
    assert.equal(preview.files, 1, 'Legacy name-only match');
    save({ segments: [null] });
    assert.equal((await services.cleanup.execute(preview.token)).skippedFiles, 1);
    assert.deepEqual(services.transcriptions.summary('fixture'), { status: 'completed', invalidTranscript: true });
    for (const changes of [
        { segments: undefined }, { segments: [null] }, { segments: [{ start: 2, end: 1, text: 'Invalid' }] },
        { segments: [{ start: '1', end: 2, text: 'Invalid' }] }, { text: '  ' }, { text: 42 },
        { model: null }, { createdAt: 'invalid' }, { diarize: 'yes' },
        { segments: [{ start: 0, end: 1, speaker: 0, text: 'я'.repeat(4 * 1024 * 1024) }] },
    ]) {
        save(changes);
        assert.equal((await services.cleanup.preview(rule)).protectedAudio, 1);
        assert.throws(() => services.summaries.start('fixture', {}), /transcript/i);
    }
    for (const changes of [{ audioFileId: 'other' }, { audioFile: 'other.webm' }]) {
        save(changes);
        assert.equal((await services.cleanup.preview(rule)).protectedAudio, 1);
    }
    save({}, 'idle');
    assert.equal((await services.cleanup.preview(rule)).protectedAudio, 1);
    save({ segments: null }, 'failed');
    const automatic = await services.cleanup.automatic(rule, Date.now(), () => true);
    assert.equal(automatic?.protectedAudio, 1);
    assert.equal(automatic?.deletedFiles, 0);
    assert.equal(readFileSync(audio, 'utf8'), 'old');
});

test('cleanup protects untranscribed audio and only removes unchanged previewed media', async t => {
    const root = mkdtempSync(join(tmpdir(), 'storage-cleanup-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'recordings', 'Meeting-fixture');
    mkdirSync(directory, { recursive: true });
    const files = [
        { id: 'audio', kind: 'audio', name: 'audio.webm' },
        { id: 'video', kind: 'screen', name: 'screen.mp4' },
        { id: 'image', kind: 'screenshot', name: 'screenshot.jpg' },
        { id: 'alias', kind: 'screenshot', name: 'alias.jpg' },
    ].map(file => ({ ...file, status: 'ready', startedAtMs: 1, bytes: 3 }));
    const session = { id: 'fixture', meetingName: 'Fixture', status: 'completed', files, createdAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-02T00:00:00Z' };
    writeFileSync(join(directory, 'session.json'), JSON.stringify(session));
    writeFileSync(join(directory, 'summary.json'), '{}');
    for (const { name } of files.slice(0, 3)) writeFileSync(join(directory, name), 'old');
    symlinkSync('summary.json', join(directory, 'alias.jpg'));
    const unlisted = 'screenshot-000003-1767302400000.jpg';
    writeFileSync(join(directory, unlisted), 'old');
    writeFileSync(join(directory, unlisted + '.json'), '{}');
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    let busy = true, transcribed = false;
    const cleanup = new MediaCleanup(controller, () => transcribed, () => busy);
    const rule = { days: 30, types: ['audio', 'screen', 'screenshot'], protectAudio: true };
    const exactCutoff = Date.parse('2026-02-01T00:00:00Z');
    assert.equal((await cleanup.preview(rule, exactCutoff)).files, 0);
    assert.equal((await cleanup.preview(rule, exactCutoff + 1)).files, 0);
    busy = false;
    const preview = await cleanup.preview(rule, exactCutoff + 2);
    assert.equal(preview.files, 3);
    assert.equal(preview.bytes, 9);
    assert.equal(preview.protectedAudio, 1);
    writeFileSync(join(directory, 'screenshot.jpg'), 'replacement');
    const result = await cleanup.execute(preview.token, exactCutoff + 3);
    assert.equal(result.deletedFiles, 2);
    assert.equal(result.skippedFiles, 1);
    assert.equal(existsSync(join(directory, 'screen.mp4')), false);
    assert.equal(existsSync(join(directory, unlisted)), false);
    assert.equal(existsSync(join(directory, unlisted + '.json')), true);
    assert.equal(existsSync(join(directory, 'audio.webm')), true);
    assert.equal(existsSync(join(directory, 'screenshot.jpg')), true);
    assert.equal(readFileSync(join(directory, 'summary.json'), 'utf8'), '{}');
    assert(!controller.getSession('fixture')?.files.some(file => file.id === 'video'));
    assert(!JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')).files.some((file: { id: string }) => file.id === 'video'));
    await assert.rejects(cleanup.execute(preview.token, exactCutoff + 4), /preview/i);
    rmSync(join(directory, 'summary.json'));
    transcribed = true;
    const audio = await cleanup.preview({ ...rule, types: ['audio'] }, exactCutoff + 5);
    assert.equal(audio.files, 1, 'A saved transcript is enough even without a summary');
    assert.equal((await cleanup.execute(audio.token, exactCutoff + 6)).deletedFiles, 1);
    assert.equal(existsSync(join(directory, 'audio.webm')), false);
});

test('automatic cleanup persists the rule and waits until the next daily run', async t => {
    const root = mkdtempSync(join(tmpdir(), 'storage-settings-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = new ScopedStore(root);
    let runs = 0;
    const automatic = async () => ({ deletedFiles: ++runs, freedBytes: 123, skippedFiles: 0, errors: 0, protectedAudio: 0, busyMeetings: 0, manualReviewCount: 2 });
    const first = new StorageSettings(store, { automatic });
    const now = Date.parse('2026-03-01T12:00:00Z');
    assert.equal(first.get().enabled, false);
    first.save({ enabled: true, days: 30, types: ['screen'], protectAudio: true }, now);
    const restarted = new StorageSettings(store, { automatic });
    await restarted.tick(now + 86400000 - 1);
    assert.equal(runs, 0);
    await Promise.all([restarted.tick(now + 86400000), restarted.tick(now + 86400000)]);
    assert.equal(runs, 1);
    const persisted = new StorageSettings(store, { automatic }).get();
    assert.equal(persisted.lastRun?.deletedFiles, 1);
    assert.equal(persisted.lastRun?.manualReviewCount, 2);
    assert.equal(persisted.nextRunAt, '2026-03-03T12:00:00.000Z');
});

test('Analyzer activity includes running jobs and fails closed on an unavailable endpoint', async () => {
    let unavailable = false;
    const transport: typeof fetch = async input => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/automation') return Response.json({ runs: [
            { recordingId: 'running-automation', state: 'running' },
            { recordingId: 'queued-automation', state: 'pending' },
            { recordingId: 'finished', state: 'succeeded' },
        ] });
        if (path === '/api/audio/jobs') return unavailable
            ? new Response(null, { status: 503 })
            : Response.json({ activeJob: { recordingId: 'running-audio' } });
        assert.equal(path, '/api/jobs');
        return Response.json({ activeJob: null });
    };
    const activity = analyzerActivity('http://analyzer.test:8089', transport)!;
    assert.deepEqual(await activity(), new Set(['running-automation', 'queued-automation', 'running-audio']));
    unavailable = true;
    await assert.rejects(activity, { status: 503 });
});

test('restart reconciles files unlinked before the manifest could be saved', t => {
    const root = mkdtempSync(join(tmpdir(), 'storage-recovery-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'recordings', 'fixture');
    mkdirSync(directory, { recursive: true });
    const files = [
        { id: 'video', name: 'screen.mp4', kind: 'screen', status: 'ready' },
        { id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready' },
    ];
    writeFileSync(join(directory, 'session.json'), JSON.stringify({ id: 'fixture', status: 'completed', createdAt: '2021-01-01', files }));
    writeFileSync(join(directory, 'audio.webm'), 'still here');
    writeFileSync(join(directory, 'media-cleanup.pending.json'), JSON.stringify(['video', 'audio']));
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    assert.deepEqual(controller.getSession('fixture')?.files, [files[1]]);
    assert.equal(existsSync(join(directory, 'media-cleanup.pending.json')), false);
    assert.equal(existsSync(join(directory, 'audio.webm')), true);
});

test('D15 interrupted captures age only from durable restart detection, legacy cases require review', async t => {
    const root = mkdtempSync(join(tmpdir(), 'cleanup-interrupted-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const shot = 'screenshot-000003-1767302400000.jpg';
    const originals = new Map<string, string>();
    for (const id of ['new', 'legacy', 'invalid', 'bad-end']) {
        const directory = join(root, 'recordings', id);
        mkdirSync(directory, { recursive: true });
        const json = JSON.stringify({ id, meetingName: id, createdAt: '2021-01-01T00:00:00Z',
            status: id === 'new' ? 'recording' : 'interrupted', files: [],
            endedAt: id === 'bad-end' ? '0' : undefined,
            interruptionDetectedAt: id === 'invalid' ? '0' : undefined });
        originals.set(id, json);
        writeFileSync(join(directory, 'session.json'), json);
        writeFileSync(join(directory, shot), 'old');
    }
    const start = () => new Controller(root, () => { throw Error('Unexpected worker'); });
    const before = Date.now();
    const first = start().getSession('new')!;
    assert.equal(first.status, 'interrupted');
    assert.equal(first.endedAt, undefined);
    const detected = Date.parse(first.interruptionDetectedAt!);
    assert.ok(detected >= before && detected <= Date.now());
    const controller = start();
    assert.equal(controller.getSession('new')!.interruptionDetectedAt, first.interruptionDetectedAt);
    const cleanup = new MediaCleanup(controller, () => false, () => false);
    const rule: CleanupRule = { days: 1, types: ['screenshot'], protectAudio: true };
    const boundary = detected + 86400000;
    const atBoundary = await cleanup.automatic(rule, boundary, () => true);
    assert.equal(atBoundary?.deletedFiles, 0);
    assert.equal(atBoundary?.manualReviewCount, 3);
    const preview = await cleanup.preview(rule, boundary + 1);
    assert.deepEqual(preview.meetings.map(m => m.id), ['new']);
    assert.equal(preview.meetings[0].interruptionDetectedAt, first.interruptionDetectedAt);
    assert.equal(preview.meetings[0].endedAt, undefined);
    assert.deepEqual(preview.manualReview.map(m => m.id).sort(), ['bad-end', 'invalid', 'legacy']);
    assert.equal((await cleanup.automatic(rule, boundary + 1, () => true))?.deletedFiles, 1);
    assert.equal(existsSync(join(root, 'recordings', 'new', shot)), false);
    for (const id of ['legacy', 'invalid', 'bad-end']) {
        const dir = join(root, 'recordings', id);
        assert.equal(readFileSync(join(dir, 'session.json'), 'utf8'), originals.get(id));
        assert.equal(readFileSync(join(dir, shot), 'utf8'), 'old');
    }
});
