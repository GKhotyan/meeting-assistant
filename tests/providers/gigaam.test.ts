import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { ProviderError } from '../../src/providers/errors';
import { GigaAMProvider } from '../../src/providers/stt/gigaam';

const origin = 'http://127.0.0.1:9876';
const model = 'gigaam-v3-e2e-rnnt';
const source = Buffer.from('webm fixture');
const input = () => ({ audio: Readable.from([source]), size: source.length, language: 'ru', diarize: false });

test('GigaAM verifies the loaded head and readiness before streaming WebM, and preserves timed text', async () => {
    const calls: string[] = [];
    const provider = new GigaAMProvider(() => origin, async (url, options) => {
        const address = new URL(String(url));
        calls.push(address.pathname);
        assert.equal(address.origin, origin);
        assert.equal(options?.redirect, 'error');
        if (address.pathname === '/health') return Response.json({ status: 'ok', model });
        if (address.pathname === '/ready') return Response.json({ status: 'ready' });
        assert.equal(options?.method, 'POST');
        assert.equal(address.pathname, '/v1/transcribe');
        assert.equal(address.searchParams.get('segments'), 'true');
        assert.equal(address.searchParams.get('variant'), 'e2e_rnnt');
        assert.equal(address.searchParams.get('diarization'), 'false');
        const headers = new Headers(options.headers);
        assert.equal(headers.get('content-type'), 'audio/webm');
        assert.equal(headers.get('content-length'), String(source.length));
        assert.deepEqual(await new Response(Readable.toWeb(options.body as unknown as Readable)).arrayBuffer().then(Buffer.from), source);
        return Response.json({ text: 'Полный текст.', segments: [{ start: 0.14, end: 1.72, text: 'Полный текст.', speaker: 0 }] });
    });
    const transcript = await provider.transcribe(input());
    assert.deepEqual(calls, ['/health', '/ready', '/v1/transcribe']);
    assert.equal(transcript.provider, 'gigaam');
    assert.equal(transcript.model, model);
    assert.equal(transcript.modelSource, 'response');
    assert.equal(transcript.language, 'ru');
    assert.equal(transcript.text, 'Полный текст.');
    assert.deepEqual(transcript.segments, [{ start: 0.14, end: 1.72, text: 'Полный текст.' }]);
});

test('GigaAM can check a draft separately and rejects a wrong or busy model before transmitting audio', async () => {
    let active = '';
    const provider = new GigaAMProvider(() => active, async url => {
        const address = new URL(String(url));
        if (address.pathname === '/health') {
            return Response.json({ status: 'ok', model: address.port === '9877' ? 'gigaam-v3-rnnt' : model });
        }
        assert.equal(address.pathname, '/ready', 'Must not upload audio when the engine is busy or has another model');
        return Response.json({ status: 'not_ready', reason: 'pool_exhausted' }, { status: 503 });
    });
    assert.equal(provider.availability().configured, false);
    assert.match((await provider.check(origin)).message, /busy/i);
    assert.equal(provider.availability().configured, false);
    assert.match((await provider.check('http://127.0.0.1:9877')).message, /E2E RNN-T/);
    active = origin;
    await assert.rejects(provider.transcribe(input()), (error: ProviderError) => error.code === 'request' && /busy/i.test(error.message));
});

test('GigaAM rejects malformed and oversized results, and honours cancellation', async () => {
    for (const result of [
        Response.json({ text: 'private transcript', segments: [{ start: 2, end: 1, text: 'private transcript' }] }),
        new Response('private transcript', { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } }),
    ]) {
        const provider = new GigaAMProvider(() => origin, async url =>
            String(url).endsWith('/health') ? Response.json({ status: 'ok', model })
                : String(url).endsWith('/ready') ? Response.json({ status: 'ready' }) : result);
        await assert.rejects(provider.transcribe(input()), (error: ProviderError) => error.code === 'response' && !error.message.includes('private'));
    }
    const provider = new GigaAMProvider(() => origin, async () => { throw Error('Must not contact the server'); });
    await assert.rejects(provider.transcribe({ ...input(), signal: AbortSignal.abort() }), (error: ProviderError) => error.code === 'timeout');
});

test('GigaAM reports an explicit engine timeout and tears down an in-flight upload on cancellation', { timeout: 5000 }, async () => {
    let responseKind = 'timeout';
    let started!: () => void;
    let disconnected!: () => void;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    const requestClosed = new Promise<void>(resolve => { disconnected = resolve; });
    const server = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok', model }));
        if (req.url === '/ready') return res.end(JSON.stringify({ status: 'ready' }));
        req.resume();
        if (responseKind === 'timeout') {
            res.writeHead(504);
            return res.end('{}');
        }
        res.on('close', disconnected);
        started();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const provider = new GigaAMProvider(() => 'http://127.0.0.1:' + (server.address() as { port: number }).port);
        await assert.rejects(provider.transcribe(input()), (error: ProviderError) => error.code === 'timeout' && /timed out/i.test(error.message));
        responseKind = 'wait';
        const abort = new AbortController();
        const pending = provider.transcribe({ ...input(), signal: abort.signal });
        await requestStarted;
        abort.abort();
        await assert.rejects(pending, (error: ProviderError) => error.code === 'timeout' && /cancelled/i.test(error.message));
        await requestClosed;
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
