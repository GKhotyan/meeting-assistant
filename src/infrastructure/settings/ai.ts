import { modelPolicy } from '../../providers/llm/model-policy';
import { AppError } from '../../core/meetings/types';
import { CredentialStore } from '../security/credential-store';
import { cleanKey } from '../security/api-key';
import { CompatibleModelSettings, isCompatibleModelId } from './compatible-models';
export type AIProvider = 'openai' | 'zai';
type Effort = 'default' | 'low' | 'medium' | 'high' | 'max';
interface Preferences {
    model: string;
    effort: Effort;
}
interface Configuration {
    provider: string;
    providers: Record<AIProvider, Preferences>;
}
const defaults = (): Configuration => ({ provider: 'zai', providers: { openai: { model: 'gpt-4.1', effort: 'default' }, zai: { model: 'glm-4.7', effort: 'default' } } });
export function aiProvider(value: unknown): AIProvider {
    if (value !== 'openai' && value !== 'zai')
        throw new AppError(400, 'Choose OpenAI or z.ai.');
    return value;
}
function summaryProvider(value: unknown): string {
    return isCompatibleModelId(value) ? value : aiProvider(value);
}
function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new AppError(400, 'Invalid AI settings.');
    return value as Record<string, unknown>;
}
function preferences(value: unknown, provider: AIProvider): Preferences {
    const input = object(value);
    if (typeof input.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(input.model))
        throw new AppError(400, 'Enter a model ID containing up to 128 letters, digits, dots, underscores, colons, slashes or hyphens.');
    const effort = input.effort ?? 'default';
    const efforts = provider === 'zai' ? ['default', 'low', 'high', 'max'] : ['default', 'low', 'medium', 'high'];
    if (typeof effort !== 'string' || !efforts.includes(effort))
        throw new AppError(400, 'Choose a supported reasoning effort preference.');
    return { model: input.model, effort: effort as Effort };
}
export class AISettings {
    private store: CredentialStore;
    constructor(root: string, private compatibleModels = new CompatibleModelSettings(root),
        private describe: (provider: AIProvider, model: string, effort: string) => unknown = modelPolicy) { this.store = new CredentialStore(root); }
    private configuration(value: Record<string, unknown>): Configuration {
        if (value.ai === undefined)
            return defaults();
        try {
            const config = object(value.ai), providers = object(config.providers);
            return { provider: summaryProvider(config.provider), providers: { openai: preferences(providers.openai, 'openai'), zai: preferences(providers.zai, 'zai') } };
        }
        catch {
            throw new AppError(409, 'Stored AI settings are damaged. Restore settings/api-keys.json and secrets/master.key from backup.');
        }
    }
    private metadataFor(value: Record<string, unknown>) {
        const config = this.configuration(value);
        const compatible = this.compatibleModels.summaryOptions(value);
        const providers: Record<string, Preferences & { configured: boolean; name?: string }> = {
            openai: { ...config.providers.openai, configured: !!value.openai },
            zai: { ...config.providers.zai, configured: !!value.zai },
            ...compatible,
        };
        if (!Object.hasOwn(providers, config.provider))
            throw new AppError(409, 'The saved summary provider is unavailable. Select another provider in AI settings.');
        return { provider: config.provider, providers };
    }
    metadata() { return this.metadataFor(this.store.read()); }
    key(provider: string) {
        if (isCompatibleModelId(provider)) return '';
        const value = this.store.read()[aiProvider(provider)];
        return value === undefined || value === '' ? '' : cleanKey(value);
    }
    save(input: unknown) {
        const value = object(input), provider = aiProvider(value.provider), options = preferences(value, provider);
        this.describe(provider, options.model, options.effort);
        if (value.activate !== undefined && typeof value.activate !== 'boolean')
            throw new AppError(400, 'Invalid provider activation preference.');
        const apiKey = value.apiKey === undefined || value.apiKey === '' ? undefined : cleanKey(value.apiKey);
        const data = this.store.read(), config = this.configuration(data);
        if (value.activate !== false)
            config.provider = provider;
        config.providers[provider] = options;
        const next = { ...data, ai: config, ...(apiKey === undefined ? {} : { [provider]: apiKey }) };
        const metadata = this.metadataFor(next);
        this.store.write(next);
        return metadata;
    }
    select(value: unknown) {
        const provider = summaryProvider(value);
        const data = this.store.read(), config = this.configuration(data);
        if (isCompatibleModelId(provider) && !Object.hasOwn(this.compatibleModels.summaryOptions(data), provider))
            throw new AppError(400, 'Choose a saved OpenAI-compatible model.');
        if (provider === 'openai' || provider === 'zai') {
            const { model, effort } = config.providers[provider];
            this.describe(provider, model, effort);
        }
        config.provider = provider;
        const next = { ...data, ai: config };
        const metadata = this.metadataFor(next);
        this.store.write(next);
        return metadata;
    }
    remove(provider: AIProvider) {
        provider = aiProvider(provider);
        const data = this.store.read();
        this.configuration(data);
        delete data[provider];
        const metadata = this.metadataFor(data);
        this.store.write(data);
        return metadata;
    }
}
export { checkAI } from '../../providers/llm/check';
