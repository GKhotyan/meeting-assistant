import { createHmac, randomBytes } from 'node:crypto';
import type { AISettings } from '../infrastructure/settings/ai';
import type { CompatibleModelSettings } from '../infrastructure/settings/compatible-models';
import { PluginRouteConflict, type ImageAnalysis, type ImageAnalysisModel } from '../plugin-sdk';
import { ProviderError } from '../providers/errors';
import type { LLMRegistry } from '../providers/llm/registry';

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
                    signal.throwIfAborted();
                    try {
                        const result = await provider.generate({
                            model: choice.model, effort: 'default', apiKey,
                            signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
                            messages: [{ role: 'user', content: instructions, image }],
                            ...(provider.supportsImageJsonOutput?.(choice.model) && { responseFormat: 'json' }),
                        });
                        return result.text;
                    } catch (error) {
                        if (error instanceof ProviderError && error.code === 'rate-limit')
                            throw new PluginRouteConflict('The image model returned HTTP 429. Check the provider request limit or quota before trying again. No automatic retry was made.');
                        throw error;
                    }
                },
            };
        },
    };
}
