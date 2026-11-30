import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { ProviderError } from '../../src/providers/errors';
import { WhisperProvider } from '../../src/providers/stt/whisper';
import { convertToWav } from '../../src/providers/stt/whisper/audio';

const origin = 'http://127.0.0.1:8178';
const sample = spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=0.12', '-c:a', 'libopus', '-f', 'webm', 'pipe:1']);
assert.equal(sample.status, 0);
const input = () => ({ audio: Readable.from([sample.stdout]), size: sample.stdout.length, language: 'ru', diarize: false });

test('Whisper checks only the configured backend and never treats a loading model as ready', async () => {
    let requests = 0;
    const provider = new WhisperProvider(origin, async (url, options) => {
        assert.equal(String(url), origin + '/health');
        assert.equal(options?.redirect, 'error');
        requests++;
        return requests === 1 ? Response.json({status:'loading model'}, {status:503}) : Response.json({status:'ok'});
    });
    assert.equal((await provider.check()).ready, false);
    assert.equal((await provider.check()).ready, true);
    assert.equal((await new WhisperProvider().check()).configured, false);
});

test('Whisper uploads PCM WAV and preserves full text, fractional segment boundaries and configured model provenance', async () => {
    const provider = new WhisperProvider(origin, async (url, options) => {
        assert.equal(String(url), origin + '/inference');
        assert.equal(options?.method, 'POST');
        const form = options?.body as FormData;
        assert.equal(form.get('language'), 'ru');
        assert.equal(form.get('response_format'), 'verbose_json');
        const wav = Buffer.from(await (form.get('file') as Blob).arrayBuffer());
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
        assert.equal(wav.readUInt32LE(4), wav.length - 8);
        const fmt = wav.indexOf('fmt ') + 8;
        assert.equal(wav.readUInt16LE(fmt), 1);
        assert.equal(wav.readUInt16LE(fmt + 2), 1);
        assert.equal(wav.readUInt32LE(fmt + 4), 16000);
        assert.equal(wav.readUInt16LE(fmt + 14), 16);
        return Response.json({text:' Полный текст.\n Ещё слова.\n',segments:[{start:1.88,end:6.74,text:' Ещё слова.',words:[{start:5}]}]});
    });
    const result = await provider.transcribe(input());
    assert.equal(result.text, 'Полный текст.\n Ещё слова.');
    assert.deepEqual(result.segments, [{start:1.88,end:6.74,text:'Ещё слова.'}]);
    assert.equal(result.model, 'large-v3-turbo');
    assert.equal(result.modelSource, 'configuration');
});

test('Whisper rejects invalid segments and oversized server responses with safe errors', async () => {
    for (const response of [
        Response.json({text:'private transcript',segments:[{text:'private',start:1.88,end:0}]}),
        new Response('private', {headers:{'Content-Length':String(65 * 1024 * 1024)}}),
        new Response('private engine diagnostics', {status:500}),
    ]) {
        const provider = new WhisperProvider(origin, async () => response);
        await assert.rejects(provider.transcribe(input()), (e: Error) => e instanceof ProviderError && !e.message.includes('private'));
    }
});

test('WAV conversion enforces the decoded disk limit and cancellation stops a waiting decoder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'whisper-audio-test-'));
    try {
        const path = join(dir, 'audio.wav');
        await assert.rejects(convertToWav(input().audio, path, AbortSignal.timeout(5000), 128), /limit/i);
        const audio = new PassThrough();
        const controller = new AbortController();
        const waiting = convertToWav(audio, join(dir, 'waiting.wav'), controller.signal);
        setTimeout(() => controller.abort(), 50);
        await assert.rejects(waiting);
        assert.equal(audio.destroyed, false);
        audio.destroy();
    } finally { await rm(dir, {recursive:true,force:true}); }
});
