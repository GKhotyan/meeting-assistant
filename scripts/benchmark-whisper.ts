/** Local diagnostic only. Run with node --import tsx scripts/benchmark-whisper.ts. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob, openSync, closeSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { WhisperProvider } from '../src/providers/stt/whisper';
import { convertToWav } from '../src/providers/stt/whisper/audio';

const defaultModes = ['A', 'B', 'C', 'D', 'E64', 'E128', 'F-metal', 'F-cpu'];
const modes = [...defaultModes, 'Blegacy', 'G0', 'Gword', 'Wfresh', 'Wwarm', 'Wreset'];
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const fullTimeout = 660_000;
const maxJson = 64 * 1024 * 1024;
type Segment = { start: number; end: number; text: string };
type Result = { text: string; segments: Segment[]; duration: number };

async function hash(path: string) {
    const sha = createHash('sha256');
    for await (const chunk of createReadStream(path)) sha.update(chunk);
    return sha.digest('hex');
}
async function json(path: string, value: unknown) {
    await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
async function unusedPort() {
    const socket = createServer();
    return new Promise<number>((resolve, reject) => {
        socket.once('error', reject);
        socket.listen(0, '127.0.0.1', () => {
            const address = socket.address();
            assert.ok(address && typeof address !== 'string');
            socket.close(error => error ? reject(error) : resolve(address.port));
        });
    });
}

function diagnostics(result: Result, offset: number, duration: number) {
    const segments = result.segments;
    const boundaries = segments.slice(1).map((current, i) => ({
        at: current.start + offset,
        deltaSeconds: +(current.start - segments[i].end).toFixed(3),
        previous: segments[i].text,
        current: current.text,
    }));
    const word = /\p{L}/u;
    const occurrences = new Map<string, number[]>();
    const segmentText = segments.map(segment => segment.text);
    for (const segment of segments) {
        const key = segment.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        if (key.split(' ').length < 3) continue;
        const starts = occurrences.get(key) ?? [];
        starts.push(segment.start + offset);
        occurrences.set(key, starts);
    }
    const half = (items: Segment[]) => {
        const text = items.map(s => s.text).join('');
        return { segments: items.length, words: text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0,
            punctuation: text.match(/\p{P}/gu)?.length ?? 0, uppercase: text.match(/\p{Lu}/gu)?.length ?? 0 };
    };
    return {
        segments: segments.length,
        firstHalf: half(segments.filter(s => s.start < duration / 2)),
        secondHalf: half(segments.filter(s => s.start >= duration / 2)),
        repeatedSegments: [...occurrences].filter(([, starts]) => starts.length > 1),
        overlaps: boundaries.filter(b => b.deltaSeconds < -0.02),
        gapsOverTwoSeconds: boundaries.filter(b => b.deltaSeconds > 2),
        possibleMidWordBreaks: boundaries.filter(b => word.test(b.previous.slice(-1)) && word.test(b.current[0] ?? '')),
        outsideAudio: segments.filter(s => s.start < 0 || s.end < s.start || s.end > duration + 0.1),
        rawTextMatchesNewlineJoin: result.text.trim() === segmentText.join('\n').trim(),
    };
}

async function main() {
    const { values } = parseArgs({ options: {
        audio: { type: 'string' }, server: { type: 'string' }, model: { type: 'string' }, out: { type: 'string' },
        modes: { type: 'string', default: defaultModes.join(',') }, 'tail-seconds': { type: 'string', default: '240' },
        'context-audio': { type: 'string' }, 'fragment-start': { type: 'string' }, 'fragment-seconds': { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node --import tsx scripts/benchmark-whisper.ts --audio recording.webm --server /path/whisper-server --model /path/model.bin --out /private/new-directory\nOptional: --modes A,B,C,D,E64,E128,F-metal,F-cpu --tail-seconds 240 --fragment-start 1200 --fragment-seconds 45\nExtra modes: Blegacy, G0 (max_context=0), Gword (split_on_word=true), Wfresh,Wwarm,Wreset (use --context-audio for the prior meeting).');
        return;
    }
    assert.ok(values.audio && values.server && values.model && values.out, 'Use --help for required arguments.');
    assert.equal(values['fragment-start'] === undefined, values['fragment-seconds'] === undefined, 'Set both fragment arguments or neither.');
    const [audio, server, model, out] = [values.audio, values.server, values.model, values.out].map(path => resolve(path));
    const selected = values.modes.split(',');
    assert.ok(selected.every(mode => modes.includes(mode)) && new Set(selected).size === selected.length, 'Invalid or duplicate mode.');
    const tailSeconds = Number(values['tail-seconds']);
    assert.ok(Number.isFinite(tailSeconds) && tailSeconds > 0, 'Invalid tail duration.');
    const audioSize = (await stat(audio)).size;
    assert.ok(audioSize > 0 && audioSize <= 2_000_000_000, 'Input must fit the application audio limit.');
    process.umask(0o077);
    await mkdir(out, { mode: 0o700 });
    const full = join(out, 'input.wav');
    await convertToWav(createReadStream(audio), full, AbortSignal.timeout(fullTimeout));
    const duration = ((await stat(full)).size - 44) / 32000;
    const manifest = {
        source: { path: audio, sha256: await hash(audio), bytes: audioSize },
        normalized: { sha256: await hash(full), duration, sampleRate: 16000, channels: 1 },
        model: { path: model, sha256: await hash(model), bytes: (await stat(model)).size },
        server: { path: server, sha256: await hash(server) },
        commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        system: { platform: platform(), arch: arch(), release: release(), cpu: cpus()[0]?.model, memory: totalmem(), node: process.version },
        ffmpeg: execFileSync(ffmpeg, ['-version'], { encoding: 'utf8' }).split('\n')[0],
        modes: selected,
    };
    await json(join(out, 'manifest.json'), manifest);
    const tailStart = Math.max(0, duration - tailSeconds);
    const fragmentStart = values['fragment-start'] === undefined ? tailStart : Number(values['fragment-start']);
    const fragmentSeconds = values['fragment-seconds'] === undefined ? duration - tailStart : Number(values['fragment-seconds']);
    assert.ok(Number.isFinite(fragmentStart) && Number.isFinite(fragmentSeconds) && fragmentStart >= 0 &&
        fragmentSeconds > 0 && fragmentStart + fragmentSeconds <= duration + 0.001, 'Fragment outside audio.');
    function cut(name: string, start: number, seconds: number) {
        const path = join(out, name + '.wav');
        execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-i', full, '-af',
            `atrim=start_sample=${Math.round(start * 16000)}:end_sample=${Math.round((start + seconds) * 16000)}`,
            '-c:a', 'pcm_s16le', path]);
        return path;
    }
    const tail = selected.includes('C') ? cut('tail', tailStart, duration - tailStart) : null;
    const fragment = selected.some(mode => mode.startsWith('F-')) ? cut('fragment', fragmentStart, fragmentSeconds) : null;
    const prime = selected.some(mode => mode === 'Wwarm' || mode === 'Wreset') ? join(out, 'prior.wav') : undefined;
    if (prime) {
        assert.ok(values['context-audio'], 'Set --context-audio for Wwarm or Wreset.');
        await convertToWav(createReadStream(values['context-audio']), prime, AbortSignal.timeout(fullTimeout));
        await json(join(out, 'prior.json'), { source: values['context-audio'], wavSha256: await hash(prime) });
    }
    let failures = 0;
    for (const mode of modes.filter(mode => selected.includes(mode))) {
        const dir = join(out, mode);
        await mkdir(dir);
        const pcm = mode === 'C' ? tail! : mode.startsWith('F-') ? fragment! : full;
        const offset = mode === 'C' ? tailStart : mode.startsWith('F-') ? fragmentStart : 0;
        const pcmDuration = ((await stat(pcm)).size - 44) / 32000;
        const fields: Record<string, string> = { language: 'ru', response_format: 'verbose_json' };
        if (['A', 'B', 'Gword', 'Wfresh', 'Wwarm', 'Wreset'].includes(mode)) fields.split_on_word = 'true';
        if (['A', 'B', 'D', 'Wreset'].includes(mode)) fields.no_context = 'true';
        if (mode === 'E64' || mode === 'E128') fields.max_context = mode.slice(1);
        if (mode === 'G0') fields.max_context = '0';
        const priorFields = { language: 'ru', response_format: 'verbose_json', split_on_word: 'true' };
        const prior = mode === 'Wwarm' || mode === 'Wreset' ? prime : undefined;
        const port = await unusedPort();
        const origin = 'http://127.0.0.1:' + port;
        const args = ['-m', model, '--host', '127.0.0.1', '--port', String(port)];
        if (mode === 'F-cpu') args.push('--no-gpu');
        const pcmHash = await hash(pcm);
        const log = openSync(join(dir, 'server.log'), 'wx', 0o600);
        const child = spawn(server, args, { stdio: ['ignore', log, log] });
        closeSync(log);
        let spawnError: Error | undefined;
        child.on('error', error => { spawnError = error; });
        const exited = new Promise(resolve => child.once('close', resolve));
        const request = {
            argv: [server, ...args], method: 'POST', path: '/inference',
            fields, priorFields: prior ? priorFields : undefined,
            inputSha256: pcmHash, inputOffsetSeconds: offset, inputDurationSeconds: pcmDuration,
            timeoutMs: fullTimeout, inputFilename: 'audio.wav',
        };
        let httpMs: number | undefined;
        const startedAt = performance.now();
        let inferenceStart = startedAt;
        const transport: typeof fetch = async (url, init) => {
            assert.equal(String(url), origin + '/inference');
            const form = init?.body;
            assert.ok(form instanceof FormData);
            const file = form.get('file');
            assert.ok(file instanceof File);
            if (mode === 'A') {
                const sha = createHash('sha256');
                for await (const chunk of file.stream() as unknown as AsyncIterable<Uint8Array>) sha.update(chunk);
                assert.equal(sha.digest('hex'), manifest.normalized.sha256, 'Adapter upload differs from normalized input');
                assert.deepEqual(Object.fromEntries([...form].filter(([key]) => key !== 'file')), fields);
            }
            const started = performance.now();
            const response = await fetch(url, init);
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            if (response.body) {
                for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                    bytes += chunk.length;
                    if (bytes > maxJson) throw Error('Response exceeded 64 MiB.');
                    chunks.push(chunk);
                }
            }
            httpMs = Math.round(performance.now() - started);
            const raw = Buffer.concat(chunks);
            await writeFile(join(dir, 'raw.json'), raw);
            await json(join(dir, 'http.json'), { status: response.status, headers: Object.fromEntries(response.headers) });
            return new Response(raw, { status: response.status, headers: response.headers });
        };
        try {
            await json(join(dir, 'request.json'), request);
            let ready = false;
            for (let i = 0; i < 240; i++) {
                if (spawnError) throw spawnError;
                if (child.exitCode !== null || child.signalCode !== null) throw Error('Server exited. See server.log.');
                try {
                    const response = await fetch(origin + '/health', { signal: AbortSignal.timeout(750) });
                    if (response.ok && (await response.json()).status === 'ok') { ready = true; break; }
                } catch { /* Wait for the model. */ }
                await delay(500);
            }
            assert.ok(ready, 'Timed out waiting for the model.');
            if (prior) {
                const form = new FormData();
                form.set('file', await openAsBlob(prior, { type: 'audio/wav' }), 'audio.wav');
                for (const [key, value] of Object.entries(priorFields)) form.set(key, value);
                const response = await transport(origin + '/inference',
                    { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(fullTimeout) });
                assert.ok(response.ok, 'Prior request failed.');
                const priorBytes = await readFile(join(dir, 'raw.json'));
                assert.ok(typeof JSON.parse(priorBytes.toString()).text === 'string', 'Invalid prior response.');
                await writeFile(join(dir, 'prior-raw.json'), priorBytes);
                httpMs = undefined;
            }
            inferenceStart = performance.now();
            if (mode === 'A') {
                const adapter = new WhisperProvider(origin, transport);
                const normalized = await adapter.transcribe({ audio: createReadStream(audio), size: audioSize, language: 'ru', diarize: false });
                await json(join(dir, 'adapter-result.json'), normalized);
                await writeFile(join(dir, 'adapter-text.txt'), normalized.text + '\n');
            } else {
                const form = new FormData();
                form.set('file', await openAsBlob(pcm, { type: 'audio/wav' }), 'audio.wav');
                for (const [key, value] of Object.entries(fields)) form.set(key, value);
                const response = await transport(origin + '/inference', { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(fullTimeout) });
                assert.ok(response.ok, 'Whisper HTTP ' + response.status);
            }
            const raw: Result = JSON.parse(await readFile(join(dir, 'raw.json'), 'utf8'));
            assert.ok(typeof raw.text === 'string' && Array.isArray(raw.segments) &&
                raw.segments.every(s => typeof s.text === 'string' && Number.isFinite(s.start) && Number.isFinite(s.end)), 'Invalid verbose response.');
            await writeFile(join(dir, 'text.txt'), raw.text);
            await json(join(dir, 'segments.json'), raw.segments.map(({ start, end, text }) =>
                ({ start, end, originalStart: start + offset, originalEnd: end + offset, text })));
            await json(join(dir, 'diagnostics.json'), diagnostics(raw, offset, pcmDuration));
            console.log(`${mode} passed in ${httpMs} ms HTTP`);
        } catch (error) {
            failures++;
            await writeFile(join(dir, 'error.txt'), String(error) + '\n');
            console.error(`${mode} failed. See ${dir}`);
        } finally {
            await json(join(dir, 'timing.json'), { startupMs: Math.round(inferenceStart - startedAt),
                elapsedMs: Math.round(performance.now() - inferenceStart), httpMs });
            child.kill('SIGTERM');
            const force = setTimeout(() => child.kill('SIGKILL'), 5000);
            await exited;
            clearTimeout(force);
        }
    }
    if (failures) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
