import { ProviderError } from '../errors';
import type { STTProvider } from './types';
export class STTRegistry {
    private providers = new Map<string, STTProvider>();
    constructor(providers: STTProvider[]) { for (const p of providers) {
        if (this.providers.has(p.id))
            throw Error('Duplicate STT provider: ' + p.id);
        this.providers.set(p.id, p);
    } }
    get(id: string) { const p = this.providers.get(id); if (!p)
        throw new ProviderError(id, 'configuration', 'Unknown STT provider.', 400); return p; }
    list() { return [...this.providers.values()].map(p => ({ id: p.id, name: p.name, model: p.model, capabilities: [...p.capabilities], ...(p.languages ? {languages:[...p.languages]} : {}), ...p.availability() })); }
}
