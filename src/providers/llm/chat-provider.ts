import type { LLMProvider, LLMInput, LLMResult } from './types';
import { modelPolicy } from './model-policy';
import { ProviderError } from '../errors';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export type RecordChatUsage = (response: {
    provider: string;
    name: string;
    model: string;
    inputTokens?: number;
    outputTokens?: number;
}) => void;

function reportedTokens(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Shared bounded Chat Completions transport; concrete modules own endpoints and identity. */
export abstract class ChatProvider implements LLMProvider {
    abstract readonly id: 'openai' | 'zai';
    abstract readonly name: string;
    protected abstract readonly endpoint: string;
    get destination() { return { endpoint: this.endpoint }; }
    abstract supportsImageInput(model: string): boolean;
    constructor(private configured: () => boolean = () => true, private transport: typeof fetch = fetch,
        private recordUsage?: RecordChatUsage) { }
    availability() { return { configured: this.configured() }; }
    describe(model: string, effort: string) { const { parameters, ...capabilities } = modelPolicy(this.id, model, effort); return { ...capabilities, reasoningEfforts: ['default', 'low', 'medium', 'high', 'max'].filter(e => { try {
            modelPolicy(this.id, model, e);
            return true;
        }
        catch {
            return false;
        } }) }; }
    async generate(input: LLMInput): Promise<LLMResult> {
        if (!input.apiKey)
            throw new ProviderError(this.id, 'configuration', 'Save an API key for the selected provider in AI settings first.', 400);
        const policy = modelPolicy(this.id, input.model, input.effort);
        const limit = this.id === 'zai' ? { max_tokens: policy.outputTokens } : { max_completion_tokens: policy.outputTokens };
        return completeChat({ id: this.id, name: this.name, endpoint: this.endpoint, apiKey: input.apiKey },
            input, { ...limit, ...policy.parameters }, this.transport, this.recordUsage);
    }
}

export async function completeChat(
    { id, name, endpoint, apiKey, usageName = name }: { id: string; name: string; endpoint: string; apiKey?: string; usageName?: string },
    input: LLMInput,
    parameters: Record<string, unknown>,
    transport: typeof fetch,
    recordUsage?: RecordChatUsage,
): Promise<LLMResult> {
    const messages = input.messages.map(({ role, content, image }) => {
        if (!image) return { role, content };
        const url = `data:${image.mime};base64,${Buffer.from(image.bytes).toString('base64')}`;
        return { role, content: [
            { type: 'text', text: content },
            { type: 'image_url', image_url: { url, ...(id === 'openai' && { detail: 'high' }) } },
        ] };
    });
    const request: RequestInit = {
        method: 'POST', headers: { ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}), 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ model: input.model, messages,
            stream: false, ...(input.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}), ...parameters }),
        redirect: 'error', signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(660000)]) : AbortSignal.timeout(660000),
    };
    input.beforeRequest?.();
    let completeResponse = false;
    try {
        const response = await transport(endpoint, request);
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            const messages: Record<number, string> = { 400: `${name} rejected the model, context size or generation parameters. Check AI settings.`, 401: `${name} did not accept the API key.`, 403: `${name} denied generation access. Check key permissions and model access.`, 404: `${name} could not find the selected model. Check the model ID.`, 429: `${name} request limit or balance reached. Check your account before retrying.` };
            throw new ProviderError(id, response.status === 429 ? 'rate-limit' : 'response',
                messages[response.status] || `${name} could not generate a summary. Try again later.`, 502, response.status);
        }
        const reader = response.body?.getReader();
        if (!reader)
            throw Error();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
            while (true) {
                const item = await reader.read();
                if (item.done) {
                    completeResponse = true;
                    break;
                }
                bytes += item.value.length;
                if (bytes > MAX_RESPONSE_BYTES)
                    throw new ProviderError(id, 'response', 'The AI response exceeded the summary size limit.');
                chunks.push(item.value);
            }
        }
        finally {
            await reader.cancel();
        }
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const inputTokens = reportedTokens(data?.usage?.prompt_tokens);
        const outputTokens = reportedTokens(data?.usage?.completion_tokens);
        // A refused or truncated completion can still consume tokens.
        if (input.onUsage) input.onUsage({
            inputTokens, outputTokens, totalTokens: reportedTokens(data?.usage?.total_tokens),
            reasoningTokens: reportedTokens(data?.usage?.completion_tokens_details?.reasoning_tokens),
            cachedInputTokens: reportedTokens(data?.usage?.prompt_tokens_details?.cached_tokens),
        });
        else recordUsage?.({ provider: id, name: usageName, model: input.model, inputTokens, outputTokens });
        const choice = data?.choices?.[0];
        if (choice?.finish_reason === 'length')
            throw new ProviderError(id, 'response', 'The model exhausted its output or reasoning allowance. No incomplete summary was saved. Try a lower reasoning effort or another model.');
        if (choice?.finish_reason !== 'stop' || choice?.message?.refusal)
            throw new ProviderError(id, 'response', 'The model did not return a complete summary. Check the selected model and source text.');
        const result = choice.message?.content;
        if (typeof result !== 'string' || !result.trim())
            throw new ProviderError(id, 'response', 'The model returned no summary text. Try a lower reasoning effort or another model.');
        return { provider: id, model: input.model, text: result.trim(), usage: { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 } };
    }
    catch (error) {
        if (error instanceof ProviderError)
            throw error;
        throw new ProviderError(id, input.signal?.aborted || (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'response', 'Summary generation failed or returned an invalid response. Check connectivity and AI settings. The provider may still have processed and charged for the request.', 502, undefined, !completeResponse);
    }
}
