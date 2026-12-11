import type { RecordChatUsage } from '../../providers/llm/chat-provider';
import type { ScopedStore } from './scoped-store';

interface ModelUsage {
    provider: string;
    name: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    requests: number;
    incompleteUsage: number;
}

const file = ['settings', 'llm-usage.json'];

export class LLMUsage {
    private trackingInterrupted = false;

    constructor(private store: ScopedStore) {}

    private readModels(): ModelUsage[] {
        const saved = this.store.read(file) as { version: number; models: ModelUsage[] } | undefined;
        if (saved === undefined) return [];
        if (saved?.version !== 1 || !Array.isArray(saved.models)) throw Error('Invalid LLM usage data');
        return saved.models.map(row => {
            if (!row || typeof row.provider !== 'string' || typeof row.name !== 'string' || typeof row.model !== 'string' ||
                ![row.inputTokens, row.outputTokens, row.requests, row.incompleteUsage].every(value => Number.isSafeInteger(value) && value >= 0) ||
                row.incompleteUsage > row.requests) throw Error('Invalid LLM usage data');
            const { provider, name, model, inputTokens, outputTokens, requests, incompleteUsage } = row;
            return { provider, name, model, inputTokens, outputTokens, requests, incompleteUsage };
        });
    }

    record: RecordChatUsage = ({ provider, name, model, inputTokens, outputTokens }) => {
        try {
            const models = this.readModels();
            const existing = models.find(row => row.provider === provider && row.model === model);
            const totals = {
                provider, name, model,
                inputTokens: (existing?.inputTokens ?? 0) + (inputTokens ?? 0),
                outputTokens: (existing?.outputTokens ?? 0) + (outputTokens ?? 0),
                requests: (existing?.requests ?? 0) + 1,
                incompleteUsage: (existing?.incompleteUsage ?? 0) + Number(inputTokens === undefined || outputTokens === undefined),
            };
            if (![totals.inputTokens, totals.outputTokens, totals.requests].every(Number.isSafeInteger))
                throw Error('LLM usage exceeds supported range');
            if (existing) Object.assign(existing, totals);
            else models.push(totals);
            this.store.write(file, { version: 1, models });
        } catch {
            // A storage failure must not discard a valid completion or trigger a retry.
            if (!this.trackingInterrupted) console.warn('Could not save LLM token statistics.');
            this.trackingInterrupted = true;
        }
    };

    snapshot() {
        const models = this.readModels().sort((a, b) => a.name.localeCompare(b.name) || a.model.localeCompare(b.model));
        return { models, trackingInterrupted: this.trackingInterrupted };
    }
}
