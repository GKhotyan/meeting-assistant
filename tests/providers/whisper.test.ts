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
    'sine=frequency=440:duration=7', '-c:a', 'libopus', '-f', 'webm', 'pipe:1']);
assert.equal(sample.status, 0);
const input = (language = 'ru') => ({ audio: Readable.from([sample.stdout]), size: sample.stdout.length, language, diarize: false });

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
        assert.deepEqual([...form.keys()].sort(), ['detect_language', 'file', 'language', 'no_context', 'response_format', 'split_on_word', 'translate']);
        assert.equal(form.get('detect_language'), 'false');
        assert.equal(form.get('translate'), 'false');
        assert.equal(form.get('split_on_word'), 'true');
        assert.equal(form.get('no_context'), 'true');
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

test('Whisper transcribes explicit languages and records only reported automatic detections', async () => {
    for (const [language, reported, expected] of [
        ['en', 'english'], ['ja', 'japanese'], ['auto', 'ukrainian', 'uk'],
        ['auto', 'en', 'en'], ['auto'], ['auto', 'not-a-language'],
    ]) {
        const provider = new WhisperProvider(origin, async (_url, options) => {
            const form = options?.body as FormData;
            assert.equal(form.get('language'), language);
            assert.equal(form.get('detect_language'), 'false');
            assert.equal(form.get('translate'), 'false');
            return Response.json({ text: 'Example transcription', language: reported });
        });
        const result = await provider.transcribe(input(language));
        assert.equal(result.language, language);
        assert.equal(result.detectedLanguage, expected);
    }
    const provider = new WhisperProvider(origin, async () => assert.fail('Unexpected upload'));
    await assert.rejects(provider.transcribe(input('multi')), { status: 400 });
    await assert.rejects(provider.transcribe({ ...input(), diarize: true }), { status: 400 });
});
test('Whisper rejoins native segment text before trimming display segments', async () => {
    const pieces = ['  Расп', 'ознавание', ' речи', ', Whisper', ' —', ' не', ' ошибка.  '];
    const raw = pieces.map((text, i) => ({ start: i / 2, end: (i + 1) / 2, text, tokens: [i + 1] }));
    const provider = new WhisperProvider(origin, async () =>
        Response.json({ text: pieces.join('\n') + '\n', segments: raw }));
    const result = await provider.transcribe(input());
    assert.equal(result.text, 'Распознавание речи, Whisper — не ошибка.');
    assert.deepEqual(result.segments, raw.map(({ start, end, text }) => ({ start, end, text: text.trim() })));
});

test('Whisper preserves boundary whitespace and accepts canonical text without segments', async () => {
    const cases = [
        { text: ' Один  \nдва!\n', segments: [{ start: 0, end: 1, text: ' Один  ' }, { start: 1, end: 2, text: 'два!' }], expected: 'Один  два!' },
        { text: 'Первое слово. Второе слово.', segments: [{ start: 0, end: 1, text: 'Первое слово.' }, { start: 1, end: 2, text: 'Второе слово.' }], expected: 'Первое слово. Второе слово.' },
        { text: 'Первое слово.\nВторое слово.', segments: [{ start: 0, end: 1, text: 'Первое слово.' }, { start: 1, end: 2, text: 'Второе слово.' }], expected: 'Первое слово.\nВторое слово.' },
        { text: ' Без меток. ', segments: [], expected: 'Без меток.' },
        { text: ' Ответ без массива. ', expected: 'Ответ без массива.' },
    ];
    for (const { expected, ...response } of cases) {
        const provider = new WhisperProvider(origin, async () => Response.json(response));
        assert.equal((await provider.transcribe(input())).text, expected);
    }
});

test('Whisper rejects unordered, overlapping and out-of-audio timelines', async () => {
    for (const times of [[[3, 3], [2, 2]], [[0, 3], [2, 4]], [[0, 7.03]], [[8, 8]]]) {
        const segments = times.map(([start, end]) => ({ start, end, text: 'private' }));
        const provider = new WhisperProvider(origin, async () => Response.json({ text: 'private', duration: 500, segments }));
        await assert.rejects(provider.transcribe(input()), (e: Error) =>
            e instanceof ProviderError && e.code === 'response' && /timing/i.test(e.message) && !e.message.includes('private'));
    }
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
