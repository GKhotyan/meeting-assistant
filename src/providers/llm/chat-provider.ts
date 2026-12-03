import type { LLMProvider, LLMInput, LLMResult } from './types';
import { modelPolicy } from './model-policy';
import { ProviderError } from '../errors';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Shared bounded Chat Completions transport; concrete modules own endpoints and identity. */
export abstract class ChatProvider implements LLMProvider {
    abstract readonly id: 'openai' | 'zai';
    abstract readonly name: string;
    protected abstract readonly endpoint: string;
    constructor(private configured: () => boolean = () => true, private transport: typeof fetch = fetch) { }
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
        const policy = modelPolicy(this.id, input.model, input.effort), usage = { inputTokens: 0, outputTokens: 0 };
        try {
            const response = await this.transport(this.endpoint, {
                method: 'POST', headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ model: input.model, messages: input.messages,
                    stream: false, ...(input.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}), ...(this.id === 'zai' ? { max_tokens: policy.outputTokens } : { max_completion_tokens: policy.outputTokens }), ...policy.parameters }),
                redirect: 'error', signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(660000)]) : AbortSignal.timeout(660000),
            });
            if (!response.ok) {
                await response.body?.cancel();
                const name = this.name;
                const messages: Record<number, string> = { 400: `${name} rejected the model, context size or generation parameters. Check AI settings.`, 401: `${name} did not accept the API key.`, 403: `${name} denied generation access. Check key permissions and model access.`, 404: `${name} could not find the selected model. Check the model ID.`, 429: `${name} request limit or balance reached. Check your account before retrying.` };
                throw new ProviderError(this.id, 'response', messages[response.status] || `${name} could not generate a summary. Try again later.`);
            }
            const reader = response.body?.getReader();
            if (!reader)
                throw Error();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            try {
                while (true) {
                    const item = await reader.read();
                    if (item.done)
                        break;
                    bytes += item.value.length;
                    if (bytes > MAX_RESPONSE_BYTES)
                        throw new ProviderError(this.id, 'response', 'The AI response exceeded the summary size limit.');
                    chunks.push(item.value);
                }
            }
            finally {
                await reader.cancel();
            }
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const choice = data?.choices?.[0];
            if (choice?.finish_reason === 'length')
                throw new ProviderError(this.id, 'response', 'The model exhausted its output or reasoning allowance. No incomplete summary was saved. Try a lower reasoning effort or another model.');
            if (choice?.finish_reason !== 'stop' || choice?.message?.refusal)
                throw new ProviderError(this.id, 'response', 'The model did not return a complete summary. Check the selected model and source text.');
            const result = choice.message?.content;
            if (typeof result !== 'string' || !result.trim())
                throw new ProviderError(this.id, 'response', 'The model returned no summary text. Try a lower reasoning effort or another model.');
            for (const [from, to] of [['prompt_tokens', 'inputTokens'], ['completion_tokens', 'outputTokens']] as const) {
                const value = data.usage?.[from];
                if (Number.isSafeInteger(value) && value >= 0)
                    usage[to] = value;
            }
            return { provider: this.id, model: input.model, text: result.trim(), usage };
        }
        catch (error) {
            if (error instanceof ProviderError)
                throw error;
            throw new ProviderError(this.id, input.signal?.aborted || (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'response', 'Summary generation failed or returned an invalid response. Check connectivity and AI settings. The provider may still have processed and charged for the request.');
        }
    }
}
