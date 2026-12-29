import { createHash } from 'node:crypto';
import { AppError, type ModelSelection } from './meetings/types';
import type { LLMProvider, LLMProviders } from '../providers/llm/types';

export interface ModelSettings {
    provider: string;
    providers: Record<string, { model: string; effort: string; name?: string; configured?: boolean }>;
}

// Only nonsecret profile identity is durable. Credential checks belong to the live form or plan.
export function profileVersion(provider: LLMProvider) {
    const d = provider.destination;
    if (d?.model) return createHash('sha256').update(JSON.stringify([
        provider.id, d.endpoint, d.revision, d.model,
    ])).digest('hex');
}

export function modelParameters(settings: ModelSettings, selection?: ModelSelection) {
    const id = selection?.provider ?? settings.provider;
    if (!Object.hasOwn(settings.providers, id))
        throw new AppError(400, 'The saved provider is unavailable. Choose another provider in Settings.');
    const preferences = settings.providers[id];
    const model = selection?.model ?? preferences.model;
    const effort = selection ? selection.effort ?? 'default' : preferences.effort;
    return { id, preferences, model, effort };
}

export function resolveModel(settings: ModelSettings, providers: LLMProviders,
    recorded?: ModelSelection, override?: ModelSelection) {
    const selection = override ?? recorded;
    const { id, preferences, model, effort } = modelParameters(settings, selection);
    const provider = providers.get(id);
    if ((selection?.profileVersion && selection.profileVersion !== profileVersion(provider)) ||
        (provider.destination?.model && model !== provider.destination.model))
        throw new AppError(409, 'The saved model or server changed. Review the profile and select it again in Settings.');
    if (preferences.configured === false || !provider.availability().configured)
        throw new AppError(400, 'Configure the selected provider or save its API key in AI settings first.');
    const policy = provider.describe(model, effort);
    if (!policy.reasoningEfforts.includes(effort))
        throw new AppError(400, 'Choose a supported reasoning effort in Settings.');
    return { provider, preferences, model, effort, policy };
}

export function parseModel(value: unknown): ModelSelection | null {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => key !== 'provider' && key !== 'model' && key !== 'effort' && key !== 'profileVersion') ||
        !('provider' in value) || typeof value.provider !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(value.provider))
        throw new AppError(400, 'Choose a model provider.');
    const selection: ModelSelection = { provider: value.provider };
    if ('model' in value) {
        if (typeof value.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value.model))
            throw new AppError(400, 'Enter a valid model ID.');
        selection.model = value.model;
    }
    if ('effort' in value) {
        if (typeof value.effort !== 'string' || !['default', 'low', 'medium', 'high', 'max'].includes(value.effort))
            throw new AppError(400, 'Choose a supported reasoning effort.');
        selection.effort = value.effort;
    }
    if ('profileVersion' in value) {
        if (typeof value.profileVersion !== 'string' || !/^[a-f0-9]{64}$/.test(value.profileVersion))
            throw new AppError(400, 'Invalid model profile version.');
        selection.profileVersion = value.profileVersion;
    }
    return selection;
}
