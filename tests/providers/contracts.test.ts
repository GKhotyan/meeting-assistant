import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DeepgramProvider } from '../../src/providers/stt/deepgram';
import { OpenAIProvider } from '../../src/providers/llm/openai';
import { ZaiProvider } from '../../src/providers/llm/zai';
import { STTRegistry } from '../../src/providers/stt/registry';
import { LLMRegistry } from '../../src/providers/llm/registry';
import { ProviderError } from '../../src/providers/errors';
import { Controller } from '../../src/core/meetings/controller';
import { Transcriptions } from '../../src/core/transcription/service';
import { Summaries } from '../../src/core/summary/service';
import type { LLMProvider } from '../../src/providers/llm/types';
import type { STTProvider } from '../../src/providers/stt/types';
test('batch Deepgram provider preserves language, timing and anonymous speakers with bounded transport', async () => {
    const audio = Readable.from(Buffer.from('fixture'));
    let request: RequestInit | undefined;
    const provider = new DeepgramProvider(() => ({ apiKey: 'fixture-secret', language: 'uk', diarize: true }), async (url, options) => {
        const query = new URL(String(url)).searchParams;
        assert.equal(query.get('model'), 'nova-3');
        assert.equal(query.get('language'), 'uk');
        assert.equal(query.get('diarize_model'), 'latest');
        request = options;
        assert.equal(options?.redirect, 'error');
        assert.ok(options?.signal);
        assert.equal((options?.headers as any).Authorization, 'Token fixture-secret');
        return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'Hello' }] }], utterances: [{ start: 1, end: 2, transcript: 'Hello', speaker: 0 }] } });
    });
    const result = await provider.transcribe({ audio, size: 7, language: 'uk', diarize: true });
    assert.equal(request?.body, audio);
    assert.equal(result.provider, 'deepgram');
    assert.equal(result.model, 'nova-3');
    assert.deepEqual(result.segments, [{ start: 1, end: 2, text: 'Hello', speaker: 0 }]);
    assert.equal(result.language, 'uk');
    audio.destroy();
});
test('LLM providers own request parameters, normalized usage and supported reasoning descriptions', async () => {
    for (const [Provider, id, model, effort] of [[OpenAIProvider, 'openai', 'gpt-5', 'high'], [ZaiProvider, 'zai', 'glm-5.3', 'max'], [ZaiProvider, 'zai', 'glm-5.4', 'high']] as const) {
        const image = model === 'glm-5.4' ? { bytes: Buffer.from('fixture'), mime: 'image/png' as const } : undefined;
        const provider = new Provider(() => true, async (url, options) => {
            assert.match(String(url), id === 'openai' ? /api.openai.com/ : /api.z.ai/);
            const body = JSON.parse(options!.body as string);
            assert.equal(body.model, model);
            assert.equal(body.reasoning_effort, effort);
            assert.equal(body.stream, false);
            assert.equal(id === 'openai' ? 'max_tokens' in body : 'max_completion_tokens' in body, false);
            if (id === 'zai')
                assert.deepEqual(body.thinking, { type: 'enabled' });
            if (image) {
                assert.equal(body.messages[0].content[1].type, 'image_url');
                assert.deepEqual(body.response_format, { type: 'json_object' });
            }
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Summary', reasoning_content: 'private' } }], usage: { prompt_tokens: 12, completion_tokens: 4 } });
        });
        const result = await provider.generate({
            model, effort, apiKey: 'fixture', messages: [{ role: 'user', content: 'source', image }],
            ...(image && { responseFormat: 'json' }),
        });
        assert.deepEqual(result, { provider: id, model, text:'Summary',usage: { inputTokens: 12, outputTokens: 4 } });
        const capabilities = provider.describe(model, effort);
        assert.ok(capabilities.reasoningEfforts.includes(effort));
        if (model === 'glm-5.4') {
            assert.deepEqual(capabilities, { contextTokens: 1000000, outputTokens: 131072, contextFallback: false, reasoningEfforts: ['default', 'low', 'high', 'max'] });
            assert.equal(provider.supportsImageInput(model), true);
            assert.ok(provider instanceof ZaiProvider);
            assert.equal(provider.supportsImageJsonOutput(model), true);
        }
    }
});
test('registries reject unknown and duplicate providers; failures and cancellation expose typed safe errors', async () => {
    assert.throws(() => new STTRegistry([]).get('unknown'), /Unknown/);
    assert.throws(() => new LLMRegistry([]).get('unknown'), /Unknown/);
    const p = new DeepgramProvider(() => ({ apiKey: 'secret', language: 'en', diarize: false }), async () => { throw new DOMException('secret', 'TimeoutError'); });
    assert.throws(() => new STTRegistry([p, p]), /Duplicate/);
    const audio = Readable.from('fixture');
    await assert.rejects(p.transcribe({ audio, size: 7, language: 'en', diarize: false }), e => e instanceof ProviderError && e.code === 'timeout' && !e.message.includes('secret'));
    audio.destroy();
    const abort = new AbortController();
    abort.abort();
    const llm = new OpenAIProvider(() => true, async (_u, options) => { options?.signal?.throwIfAborted(); throw Error('secret'); });
    await assert.rejects(llm.generate({ model: 'gpt-4.1', effort: 'default', apiKey: 'secret', messages: [], signal: abort.signal }), e => e instanceof ProviderError && e.code === 'timeout' && !e.message.includes('secret'));
});
test('core runs fake STT and LLM, publishes readable persisted results, and survives an optional hook failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ma-fake-provider-')), dir = join(root, 'recordings', 'fixture');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'fixture', meetingName: 'Fixture', botName: 'Notes', createdAt: '2026-01-01', status: 'completed', files: [{ id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready', bytes: 7 }] }));
    writeFileSync(join(dir, 'audio.webm'), 'fixture');
    const controller = new Controller(root, () => { throw Error('No worker'); });
    const events: string[] = [];
    let transcription!: Transcriptions, summary!: Summaries, calls = 0;
    const stt: STTProvider = { id: 'fake-stt', name: 'Fake', capabilities: ['batch'], availability: () => ({ configured: true }), transcribe: async (input) => { assert.equal(input.language,'ru'); for await (const _ of input.audio) { } return { provider: 'fake-stt', model: 'arbitrary-model', text: 'All source text', language: 'en', createdAt: '2026-01-01', segments: [] }; } };
    const llm: LLMProvider = { id: 'fake-llm', name: 'Fake', availability: () => ({ configured: true }), describe: () => ({ contextTokens: 16000, outputTokens: 4000, contextFallback: false, reasoningEfforts: ['default'] }), generate: async (input) => { calls++; assert.match(input.messages[1].content, /All source text/); return { provider:'fake-llm',model:'fake',text:'Summary',usage: { inputTokens: 1, outputTokens: 1 } }; } };
    const sink = { dispatch: async (event: any) => { events.push(event.type); if (event.type === 'transcript.completed')
            assert.equal(transcription.get('fixture').status, 'completed');
        else
            assert.equal(summary.get('fixture').status, 'completed'); } };
    transcription = new Transcriptions(controller, new STTRegistry([stt]), 'fake-stt', sink);
    summary = new Summaries(controller, transcription, { metadata: () => ({ provider: 'fake-llm', providers: { 'fake-llm': { model: 'fake', effort: 'default' } } }) }, new LLMRegistry([llm]), () => [], { ...sink, beforeSummaryGeneration: async () => { throw Error('Optional extension failed'); } });
    transcription.start('fixture', {});
    for (let i = 0; transcription.isRunning('fixture') && i < 100; i++)
        await new Promise(r => setTimeout(r, 5));
    assert.equal(transcription.get('fixture').status, 'completed');
    await summary.start('fixture', { formVersion: (await summary.form('fixture')).formVersion });
    for (let i = 0; summary.isRunning('fixture') && i < 100; i++)
        await new Promise(r => setTimeout(r, 5));
    assert.equal(summary.get('fixture').result?.text, 'Summary');
    assert.equal(calls, 1);
    assert.deepEqual(events, ['transcript.completed', 'summary.generated']);
});

test('LLM providers enable JSON mode only when the caller requests it', async () => {
    for (const Provider of [OpenAIProvider, ZaiProvider]) {
        let requested: unknown;
        const provider = new Provider(() => true, async (_url, options) => {
            requested = JSON.parse(options!.body as string).response_format;
            return Response.json({choices:[{finish_reason:'stop',message:{content:'{"decisions":[]}'}}]});
        });
        const input = {model:Provider===OpenAIProvider?'gpt-4.1':'glm-5.3-flash',effort:'default',apiKey:'fixture',messages:[{role:'user' as const,content:'Return JSON.'}]};
        await provider.generate({...input,responseFormat:'json'} as typeof input & {responseFormat:'json'});
        assert.deepEqual(requested,{type:'json_object'});
        await provider.generate(input);
        assert.equal(requested,undefined,'ordinary summaries keep their existing text format');
    }
});
