import { untilCancelled } from '../core/work-lifecycle';
import { createHmac, randomBytes } from 'node:crypto';
import type { AISettings } from '../infrastructure/settings/ai';
import { isCompatibleModelId } from '../infrastructure/settings/compatible-models';
import { ImageRequestError, PluginRouteConflict, type ImageAnalysis, type ImageAnalysisModel } from '../plugin-sdk';
import { ProviderError } from '../providers/errors';
import type { LLMRegistry } from '../providers/llm/registry';

const imageRequestTimeoutMs = 90000;
const imageHttpAdvice: Partial<Record<number, string>> = {
    400: 'Check whether the selected model accepts images and the requested output format.',
    401: 'Check the provider API key.',
    403: 'Check the API key permissions and model access.',
    404: 'Check the provider endpoint and model ID.',
};

function imageProviderFailure(error: ProviderError): string {
    if (error.code === 'rate-limit')
        return 'The image model returned HTTP 429. Check the provider request limit or quota before trying again.';
    if (error.code === 'configuration')
        return 'Check the provider configuration in AI settings.';
    if (error.upstreamStatus !== undefined) {
        const advice = imageHttpAdvice[error.upstreamStatus];
        return `The image model returned HTTP ${error.upstreamStatus}.${advice ? ' ' + advice : ''}`;
    }
    return 'The image model did not return a usable response. Check the provider connection and the selected model.';
}

export function createPluginImageAnalysis(settings: AISettings, providers: LLMRegistry, stopping?: AbortSignal): ImageAnalysis {
    const processKey = randomBytes(32);

    function* offers(saved?: Pick<ImageAnalysisModel, 'id' | 'model'>, onlyProvider?: string) {
        for (const [id, selected] of Object.entries(settings.metadata().providers)) {
            if (!selected.configured || (onlyProvider !== undefined && id !== onlyProvider)) continue;
            const provider = providers.get(id);
            const apiKey = settings.key(id) || undefined;
            const destination = provider.destination;
            // Keep the durable connection identity of legacy compatible profiles.
            const connectionRevision = destination?.revision ?? (isCompatibleModelId(id) ? id : undefined);
            const candidates = new Set([selected.model, ...(provider.imageModels ?? [])]);
            // Built-in providers can keep a previously selected model when their summary model changes.
            if (provider.imageModels && saved?.id === id) candidates.add(saved.model);
            for (const model of candidates) {
                if (!provider.supportsImageInput?.(model)) continue;
                const entry = { id, name: provider.name, model, endpoint: destination?.endpoint };
                const selection = createHmac('sha256', processKey)
                    .update(JSON.stringify([entry, connectionRevision, provider.credentialVersion, apiKey])).digest('hex');
                yield { choice: { ...entry, selection, connectionRevision }, provider, apiKey };
            }
        }
    }

    return {
        models(saved) {
            return Array.from(offers(saved), ({ choice }) => choice);
        },
        prepare(id, selection, model) {
            const offer = Array.from(offers(model === undefined ? undefined : { id, model }, id))
                .find(({ choice }) => choice.selection === selection);
            if (!offer) return undefined;
            const { choice, provider, apiKey } = offer;
            return {
                id, name: choice.name, model: choice.model,
                async analyze(image, instructions, signal, beforeRequest) {
                    signal.throwIfAborted();
                    stopping?.throwIfAborted();
                    const timeout = AbortSignal.timeout(imageRequestTimeoutMs);
                    const requestSignal = AbortSignal.any([signal, timeout]);
                    try {
                        const result = await untilCancelled(provider.generate({
                            model: choice.model, effort: 'default', apiKey, signal: requestSignal,
                            messages: [{ role: 'user', content: instructions, image }],
                            ...(provider.supportsImageJsonOutput?.(choice.model) && { responseFormat: 'json' }),
                            beforeRequest: () => {
                                stopping?.throwIfAborted();
                                requestSignal.throwIfAborted();
                                beforeRequest?.();
                            },
                        }), requestSignal);
                        return result.text;
                    } catch (error) {
                        if (error instanceof PluginRouteConflict) throw error;
                        const failure = error instanceof ProviderError ? error : undefined;
                        const status = failure?.upstreamStatus;
                        const isTimeout = !signal.aborted &&
                            (timeout.aborted || failure?.code === 'timeout' || status === 408 || status === 504);
                        const unknown = isTimeout || signal.aborted || failure?.outcomeUnknown ||
                            (status !== undefined && status >= 500);
                        const message = isTimeout
                            ? (status === undefined ? 'The image model request timed out.' : `The image model returned HTTP ${status}.`)
                            : failure ? imageProviderFailure(failure) : 'The image model request could not finish.';
                        throw new ImageRequestError(message, unknown ? 'unknown' : 'failed', isTimeout, status);
                    }
                },
            };
        },
    };
}
