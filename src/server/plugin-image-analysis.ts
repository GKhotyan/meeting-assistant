import { createHmac, randomBytes } from 'node:crypto';
import type { AISettings } from '../infrastructure/settings/ai';
import type { CompatibleModelSettings } from '../infrastructure/settings/compatible-models';
import { PluginRouteConflict, type ImageAnalysis, type ImageAnalysisModel } from '../plugin-sdk';
import { ProviderError } from '../providers/errors';
import type { LLMRegistry } from '../providers/llm/registry';

const imageRequestTimeoutMs = 90000;
const maxImageRequestAttempts = 3;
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

export function createPluginImageAnalysis(settings: AISettings, compatibleModels: CompatibleModelSettings, providers: LLMRegistry): ImageAnalysis {
    const processKey = randomBytes(32);
    function models(saved?: Pick<ImageAnalysisModel, 'id' | 'model'>) {
        const revisions = compatibleModels.connectionRevisions();
        return Object.entries(settings.metadata().providers).flatMap(([id, selected]) => {
            if (!selected.configured) return [];
            const provider = providers.get(id);
            const candidates = new Set([selected.model, ...(provider.imageModels ?? [])]);
            // Built-in providers can keep a previously selected model when their summary model changes.
            if (provider.imageModels && saved?.id === id) candidates.add(saved.model);
            return [...candidates].filter(model => provider.supportsImageInput?.(model)).map(model => {
                const entry = { id, name: provider.name, model };
                const connectionRevision = revisions.get(id);
                const selection = createHmac('sha256', processKey)
                    .update(JSON.stringify([entry, connectionRevision])).digest('hex');
                return { ...entry, selection, connectionRevision };
            });
        });
    }
    return {
        models,
        prepare(id, selection, model) {
            const choice = models(model === undefined ? undefined : { id, model })
                .find(entry => entry.id === id && entry.selection === selection);
            if (!choice) return undefined;
            const provider = providers.get(id);
            const apiKey = settings.key(id) || undefined;
            return {
                id, name: choice.name, model: choice.model,
                async analyze(image, instructions, signal) {
                    for (let attempt = 1; attempt <= maxImageRequestAttempts; attempt++) {
                        signal.throwIfAborted();
                        const timeout = AbortSignal.timeout(imageRequestTimeoutMs);
                        try {
                            const result = await provider.generate({
                                model: choice.model, effort: 'default', apiKey,
                                signal: AbortSignal.any([signal, timeout]),
                                messages: [{ role: 'user', content: instructions, image }],
                                ...(provider.supportsImageJsonOutput?.(choice.model) && { responseFormat: 'json' }),
                            });
                            return result.text;
                        } catch (error) {
                            signal.throwIfAborted();
                            if (timeout.aborted) continue;
                            if (error instanceof ProviderError) {
                                if (error.code === 'timeout' || error.upstreamStatus === 408 || error.upstreamStatus === 504)
                                    continue;
                                const retryNote = attempt === 1 ? ' No automatic retry was made.' : '';
                                throw new PluginRouteConflict(imageProviderFailure(error) + retryNote);
                            }
                            throw error;
                        }
                    }
                    throw new PluginRouteConflict('The image model request timed out three times. Select Continue to try this screenshot again.');
                },
            };
        },
    };
}
