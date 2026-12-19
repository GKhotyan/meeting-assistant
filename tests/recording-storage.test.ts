import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Controller } from '../src/core/meetings/controller';
import type { RecordingFile } from '../src/core/meetings/types';
import { MediaCleanup } from '../src/core/recording/cleanup';
import { recoveryFile, saveAudioFinalization } from '../src/core/recording/recovery';
import { recordScreenshots } from '../src/core/recording/screenshots';
import { checkRecordingSpace } from '../src/core/recording/space';
import { recordingUsage } from '../src/core/recording/usage';
import { AudioWriter } from '../src/core/recording/writer';
import { recordingSpaceConfig } from '../src/server/recording-space-config';

const MiB = 1024 ** 2;
const input = { meetingUrl: 'https://zoom.us/j/123456789', botName: 'Test', recordingMode: 'audio' as const };
const mode = (path: string) => lstatSync(path).mode & 0o7777;
function temporary(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'recording-storage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

class Worker extends EventEmitter {
    kill() { return true; }
    send() {}
}

test('new meetings and session snapshots are private while an existing Docker volume keeps its mode', async t => {
    const root = temporary(t);
    const recordings = join(root, 'recordings');
    mkdirSync(recordings, { mode: 0o755 });
    chmodSync(recordings, 0o2755);
    const volumeMode = mode(recordings);
    const worker = new Worker();
    const controller = new Controller(root, () => worker);
    const session = await controller.startSession(input);
    const directory = controller.getSessionDirectory(session.id);
    worker.emit('message', { type: 'status', status: 'recording' });
    assert.equal(mode(recordings), volumeMode);
    assert.equal(mode(directory), 0o700);
    assert.equal(mode(join(directory, 'session.json')), 0o600);
    worker.emit('exit');
});

test('new screenshots, sidecars and capture workspace stay private on an existing volume', async t => {
    const directory = temporary(t);
    const screenshots = await recordScreenshots(directory, async path => {
        assert.equal(mode(path), 0o600);
        writeFileSync(path, 'screenshot');
    });
    const [frame] = await screenshots.stop();
    assert.equal(mode(join(directory, frame.name)), 0o600);
    assert.equal(mode(join(directory, frame.name + '.json')), 0o600);
});

test('configured start and finalization budgets apply independently', async t => {
    const root = temporary(t);
    const policy = { minimumFreeBytes: 64 * MiB, finalizationReserveBytes: 32 * MiB };
    const controller = new Controller(root, () => assert.fail('Unexpected worker'),
        undefined, undefined, undefined, { available: () => 95 * MiB, policy });
    await assert.rejects(() => controller.startSession(input), {
        status: 503, message: /95 MiB available, 96 MiB required/,
    });
    const writer = new AudioWriter(root, { available: () => 31 * MiB, policy });
    writer.append(0, Buffer.from('fragment'));
    await assert.rejects(writer.finalize(), { status: 503, message: /31 MiB available, 33 MiB required/ });
    assert.ok(existsSync(join(root, 'audio-parts/000000.webm')));
});

test('low or unreadable capacity blocks starts before creating a meeting or launching a worker', async t => {
    const root = temporary(t);
    const controller = new Controller(root, () => assert.fail('Unexpected worker'),
        undefined, undefined, undefined, { available: () => 128 * MiB });
    await assert.rejects(() => controller.startSession(input), {
        status: 503,
        message: /128 MiB available, 272 MiB required/,
    });
    assert.deepEqual(readdirSync(join(root, 'recordings')), []);
    const unreadable = new Controller(root, () => assert.fail('Unexpected worker'),
        undefined, undefined, undefined, { available: () => { throw Error(root); } });
    await assert.rejects(() => unreadable.startSession(input), {
        status: 503,
        message: /^Could not check free space on the recordings volume\./,
    });
});

test('growing capture reserve triggers a stop while there is still room to finalize', () => {
    const free = () => 316 * MiB;
    checkRecordingSpace('/recordings', 0, false, free);
    checkRecordingSpace('/recordings', 22 * MiB, false, free);
    assert.throws(() => checkRecordingSpace('/recordings', 23 * MiB, false, free), { status: 503, message: /Low disk space/ });
    checkRecordingSpace('/recordings', 23 * MiB, true, free);
});

test('insufficient remux space leaves complete chunks and creates no working files', async t => {
    const root = temporary(t);
    const writer = new AudioWriter(root, { available: () => 16 * MiB });
    writer.append(0, Buffer.from('recorded fragment'));
    await assert.rejects(writer.finalize(), { status: 503, message: /Low disk space/ });
    assert.deepEqual(readdirSync(root), ['audio-parts']);
    assert.equal(readFileSync(join(root, 'audio-parts/000000.webm'), 'utf8'), 'recorded fragment');
});

test('worker killed during remux leaves private working files and the ordered recovery source', async t => {
    const root = temporary(t);
    const ffmpeg = join(root, 'interrupt-ffmpeg.sh');
    writeFileSync(ffmpeg, '#!/bin/sh\nfor output do :; done\nprintf partial > "$output"\nkill -KILL "$PPID"\n', { mode: 0o700 });
    const child = spawnSync(process.execPath, ['--require', 'tsx/cjs', '--eval', `
        const { AudioWriter } = require(process.argv[1]);
        const writer = new AudioWriter(process.argv[2], { available: () => 1024 ** 3 });
        writer.append(0, Buffer.from('first'));
        writer.append(1, Buffer.from('tail'));
        writer.finalize().catch(error => { console.error(error); process.exitCode = 1; });
    `, require.resolve('../src/core/recording/writer'), root], {
        env: { ...process.env, FFMPEG: ffmpeg }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(existsSync(join(root, 'audio.webm')), false);
    assert.equal(mode(join(root, 'audio-stream.partial.webm')), 0o600);
    assert.equal(mode(join(root, 'audio-finalizing.webm')), 0o600);
    assert.equal(readFileSync(join(root, 'audio-stream.partial.webm'), 'utf8'), 'firsttail');
    assert.equal(readFileSync(join(root, 'audio-parts/000000.webm'), 'utf8'), 'first');
    assert.equal(readFileSync(join(root, 'audio-parts/000001.webm'), 'utf8'), 'tail');
    const { availableBytes, ...usage } = await recordingUsage(root, []);
    assert.ok(typeof availableBytes === 'number');
    assert.deepEqual(usage, { finalAudioBytes: 0, recoveryChunkBytes: 9, temporaryBytes: 16 });
});

test('manual and automatic media cleanup preserve recovery after deleting a final file and skip working streams', async t => {
    const root = temporary(t);
    const directory = join(root, 'recordings', 'fixture');
    mkdirSync(join(directory, 'audio-parts'), { recursive: true });
    writeFileSync(join(directory, 'audio-parts/000000.webm'), 'recoverable audio');
    writeFileSync(join(directory, 'audio-parts/000001.webm.partial'), 'tail');
    writeFileSync(join(directory, 'audio.webm'), 'final');
    writeFileSync(join(directory, 'audio-stream.partial.webm'), 'raw');
    symlinkSync('../audio.webm', join(directory, 'audio-parts/000002.webm'));
    const files: RecordingFile[] = ['audio.webm', 'audio-stream.partial.webm'].map((name, i) => ({
        id: 'audio-' + i, name, kind: 'audio', status: 'ready', startedAtMs: 1, bytes: 5,
    }));
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
        id: 'fixture', meetingName: 'Fixture', status: 'completed', files,
        createdAt: '2021-01-01T00:00:00Z', endedAt: '2021-01-02T00:00:00Z',
    }));
    const controller = new Controller(root, () => assert.fail('Unexpected worker'));
    const cleanup = new MediaCleanup(controller, () => false, () => false);
    const rule = { days: 1, types: ['audio' as const], protectAudio: false };
    const counts = await recordingUsage(directory, files);
    assert.equal(counts.finalAudioBytes, 5);
    assert.equal(counts.recoveryChunkBytes, 17);
    assert.equal(counts.temporaryBytes, 7);
    const preview = await cleanup.preview(rule);
    assert.equal(preview.files, 1);
    assert.equal((await cleanup.previewRecovery()).files, 0);
    assert.equal((await cleanup.execute(preview.token)).deletedFiles, 1);
    assert.equal(existsSync(join(directory, 'audio.webm')), false);
    assert.equal((await cleanup.preview(rule)).files, 0);
    assert.equal((await cleanup.automatic(rule, Date.now(), () => true))?.deletedFiles, 0);
    assert.equal(readFileSync(join(directory, 'audio-parts/000000.webm'), 'utf8'), 'recoverable audio');
    assert.equal(readFileSync(join(directory, 'audio-stream.partial.webm'), 'utf8'), 'raw');
});

async function syntheticFinalization(directory: string, sessionId: string) {
    const audio = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-t', '0.2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1']);
    assert.equal(audio.status, 0, audio.stderr.toString());
    const writer = new AudioWriter(directory, { available: () => 1024 ** 3, sessionId });
    writer.append(0, audio.stdout);
    return writer.finalize();
}

async function finalizedMeeting(t: TestContext, status = 'completed') {
    const root = temporary(t);
    const directory = join(root, 'recordings', 'fixture');
    mkdirSync(directory, { recursive: true });
    const chunk = join(directory, 'audio-parts', '000000.webm');
    const file = await syntheticFinalization(directory, 'fixture');
    const final = join(directory, file.name);
    assert.equal(mode(final), 0o600);
    assert.equal(mode(chunk), 0o600);
    assert.equal(mode(join(directory, 'audio-parts')) & 0o777, 0o700);
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
        id: 'fixture', meetingName: 'Fixture', status, files: [file],
        createdAt: '2021-01-01T00:00:00Z', endedAt: '2021-01-02T00:00:00Z',
    }));
    const restart = () => {
        const controller = new Controller(root, () => assert.fail('Unexpected worker'));
        return { controller, cleanup: new MediaCleanup(controller, () => true, () => false) };
    };
    return { directory, chunk, final, restart };
}

test('recovery cleanup reuses a recorded finalization and protects the final audio across restarts', async t => {
    const { chunk, final, restart } = await finalizedMeeting(t);
    const { cleanup } = restart();
    const rule = { days: 1, types: ['audio' as const], protectAudio: false };
    const media = await cleanup.preview(rule);
    assert.equal(media.files, 1);
    const recovery = await cleanup.previewRecovery();
    assert.equal(recovery.files, 1);
    assert.equal(recovery.bytes, lstatSync(chunk).size);
    assert.equal((await cleanup.executeRecovery(recovery.token)).deletedFiles, 1);
    assert.equal(existsSync(chunk), false);
    assert.equal((await cleanup.execute(media.token)).deletedFiles, 0);
    assert.equal((await restart().cleanup.automatic(rule, Date.now(), () => true))?.deletedFiles, 0);
    assert.equal(existsSync(final), true);
});

for (const replacement of ['missing', 'damaged', 'other valid audio'] as const) {
    test('recovery confirmation keeps the chunks when final audio becomes ' + replacement, async t => {
        const { chunk, final, restart } = await finalizedMeeting(t);
        const { cleanup } = restart();
        const preview = await cleanup.previewRecovery();
        assert.equal(preview.files, 1);
        if (replacement === 'missing') {
            const media = await cleanup.preview({ days: 1, types: ['audio'], protectAudio: false });
            assert.equal((await cleanup.execute(media.token)).deletedFiles, 1);
        } else if (replacement === 'damaged') {
            writeFileSync(final, Buffer.alloc(lstatSync(final).size));
        } else {
            const second = await finalizedMeeting(t);
            writeFileSync(final, readFileSync(second.final));
        }
        assert.equal((await cleanup.executeRecovery(preview.token)).deletedFiles, 0);
        assert.equal((await restart().cleanup.previewRecovery()).files, 0);
        assert.ok(existsSync(chunk));
    });
}

for (const status of ['failed', 'stopping']) {
    test('recovery stays after a ' + status + ' recording even with playable audio', async t => {
        const { chunk, restart } = await finalizedMeeting(t, status);
        const { controller, cleanup } = restart();
        assert.equal(controller.getSession('fixture')?.status, status === 'stopping' ? 'interrupted' : status);
        assert.equal((await cleanup.previewRecovery()).files, 0);
        assert.ok(existsSync(chunk));
    });
}

test('a genuine FFmpeg remux failure preserves its source and private working files', async t => {
    const directory = temporary(t);
    const writer = new AudioWriter(directory, { sessionId: 'fixture', available: () => 1024 ** 3 });
    writer.append(0, Buffer.from('not an audio stream'));
    await assert.rejects(writer.finalize(), /Could not finalize audio/);
    assert.equal(existsSync(join(directory, 'audio.webm')), false);
    assert.equal(existsSync(join(directory, 'audio-finalization.json')), false);
    assert.equal(mode(join(directory, 'audio-finalizing.webm')), 0o600);
    assert.equal(mode(join(directory, 'audio-stream.partial.webm')), 0o600);
    assert.equal(readFileSync(join(directory, 'audio-parts/000000.webm'), 'utf8'), 'not an audio stream');
});

test('confirmation keeps chunks if the persisted meeting is interrupted since preview', async t => {
    const { directory, chunk, restart } = await finalizedMeeting(t);
    const { cleanup } = restart();
    const preview = await cleanup.previewRecovery();
    assert.equal(preview.files, 1);
    const path = join(directory, 'session.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...manifest, status: 'interrupted' }));
    assert.equal((await cleanup.executeRecovery(preview.token)).skippedFiles, 1);
    assert.ok(existsSync(chunk));
});

test('disk configuration rejects invalid thresholds and preserves the documented defaults', () => {
    assert.deepEqual(recordingSpaceConfig({}), { minimumFreeBytes: 256 * MiB, finalizationReserveBytes: 16 * MiB });
    for (const value of ['0', '-1', '1.5', 'Infinity', '128 MiB']) {
        assert.throws(() => recordingSpaceConfig({ RECORDING_MIN_FREE_MIB: value }), /RECORDING_MIN_FREE_MIB/);
        assert.throws(() => recordingSpaceConfig({ RECORDING_FINALIZATION_RESERVE_MIB: value }), /RECORDING_FINALIZATION_RESERVE_MIB/);
    }
});

test('confirmation keeps chunks if full decode fails even with matching finalization evidence', async t => {
    const { directory, final, chunk, restart } = await finalizedMeeting(t);
    writeFileSync(final, Buffer.alloc(lstatSync(final).size));
    // Simulate unreadable media with otherwise matching metadata.
    saveAudioFinalization(directory, 'fixture', [recoveryFile(chunk).identity]);
    const { cleanup } = restart();
    const preview = await cleanup.previewRecovery();
    assert.equal(preview.files, 1);
    assert.equal((await cleanup.executeRecovery(preview.token)).skippedFiles, 1);
    assert.ok(existsSync(chunk));
    assert.equal(existsSync(join(directory, 'audio-recovery-cleanup.json')), false);
});

test('confirmation keeps chunks when final-audio protection cannot be saved', async t => {
    const { directory, chunk, restart } = await finalizedMeeting(t);
    const { cleanup } = restart();
    const preview = await cleanup.previewRecovery();
    assert.equal(preview.files, 1);
    mkdirSync(join(directory, 'audio-recovery-cleanup.json'));
    assert.equal((await cleanup.executeRecovery(preview.token)).errors, 1);
    assert.ok(existsSync(chunk));
});

test('a completed meeting keeps its recovery chunks until the worker has exited', async t => {
    const root = temporary(t);
    const worker = new Worker();
    const controller = new Controller(root, () => worker);
    const cleanup = new MediaCleanup(controller, () => true, () => false);
    const { id } = await controller.startSession(input);
    worker.emit('message', { type: 'status', status: 'recording' });
    const directory = controller.getSessionDirectory(id);
    const file = await syntheticFinalization(directory, id);
    worker.emit('message', { type: 'done', files: [file] });
    assert.equal(controller.getSession(id)?.status, 'completed');
    assert.equal(cleanup.previewRecovery().files, 0);
    worker.emit('exit');
    assert.equal(cleanup.previewRecovery().files, 1);
});
