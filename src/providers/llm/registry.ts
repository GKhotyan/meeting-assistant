import { ProviderError } from '../errors';
import type { LLMProvider } from './types';
export class LLMRegistry {
    private providers = new Map<string, LLMProvider>();
    constructor(providers: LLMProvider[]) { for (const p of providers) {
        if (this.providers.has(p.id))
            throw Error('Duplicate LLM provider: ' + p.id);
        this.providers.set(p.id, p);
    } }
    get(id: string) { const p = this.providers.get(id); if (!p)
        throw new ProviderError(id, 'configuration', 'Unknown LLM provider.', 400); return p; }
    list() { return [...this.providers.values()].map(p => ({ id: p.id, name: p.name, ...p.availability() })); }
}
