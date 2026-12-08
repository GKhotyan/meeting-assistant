import { AppError } from '../../core/meetings/types';
import { CredentialStore } from '../security/credential-store';
import { cleanKey } from '../security/api-key';
export type AIProvider = 'openai' | 'zai';
type Effort = 'default' | 'low' | 'medium' | 'high' | 'max';
interface Preferences {
    model: string;
    effort: Effort;
}
interface Configuration {
    provider: AIProvider;
    providers: Record<AIProvider, Preferences>;
}
const defaults = (): Configuration => ({ provider: 'zai', providers: { openai: { model: 'gpt-4.1', effort: 'default' }, zai: { model: 'glm-4.7', effort: 'default' } } });
export function aiProvider(value: unknown): AIProvider {
    if (value !== 'openai' && value !== 'zai')
        throw new AppError(400, 'Choose OpenAI or z.ai.');
    return value;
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
    constructor(root: string) { this.store = new CredentialStore(root); }
    private configuration(value: Record<string, unknown>): Configuration {
        if (value.ai === undefined)
            return defaults();
        try {
            const config = object(value.ai), providers = object(config.providers);
            return { provider: aiProvider(config.provider), providers: { openai: preferences(providers.openai, 'openai'), zai: preferences(providers.zai, 'zai') } };
        }
        catch {
            throw new AppError(409, 'Stored AI settings are damaged. Restore settings/api-keys.json and secrets/master.key from backup.');
        }
    }
    private metadataFor(value: Record<string, unknown>) {
        const config = this.configuration(value);
        return { ...config, providers: { openai: { ...config.providers.openai, configured: !!value.openai }, zai: { ...config.providers.zai, configured: !!value.zai } } };
    }
    metadata() { return this.metadataFor(this.store.read()); }
    key(provider: AIProvider) { const value = this.store.read()[aiProvider(provider)]; return value === undefined || value === '' ? '' : cleanKey(value); }
    save(input: unknown) {
        const value = object(input), provider = aiProvider(value.provider), options = preferences(value, provider);
        if (value.activate !== undefined && typeof value.activate !== 'boolean')
            throw new AppError(400, 'Invalid provider activation preference.');
        const apiKey = value.apiKey === undefined || value.apiKey === '' ? undefined : cleanKey(value.apiKey);
        const data = this.store.read(), config = this.configuration(data);
        if (value.activate !== false)
            config.provider = provider;
        config.providers[provider] = options;
        const next = { ...data, ai: config, ...(apiKey === undefined ? {} : { [provider]: apiKey }) };
        this.store.write(next);
        return this.metadataFor(next);
    }
    select(provider: AIProvider) {
        provider = aiProvider(provider);
        const data = this.store.read(), config = this.configuration(data);
        config.provider = provider;
        const next = { ...data, ai: config };
        this.store.write(next);
        return this.metadataFor(next);
    }
    remove(provider: AIProvider) {
        provider = aiProvider(provider);
        const data = this.store.read();
        this.configuration(data);
        delete data[provider];
        this.store.write(data);
        return this.metadataFor(data);
    }
}
export { checkAI } from '../../providers/llm/check';
