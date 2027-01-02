import type { RecordChatUsage } from '../../providers/llm/chat-provider';
import type { ReportedUsage } from '../../providers/llm/types';
import type { ScopedStore } from './scoped-store';

const metrics = ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cachedInputTokens'] as const;
const outcomes = ['succeeded', 'failed', 'cancelled', 'uncertain', 'invalid', 'timeout'] as const;
type Outcome = typeof outcomes[number];
type Counters = Partial<Record<Outcome | 'durationMs' | 'requests', number>> &
    Partial<Record<typeof metrics[number], { reported: number; tokens: number }>>;
type Analysis = ReportedUsage & { durationMs: number; outcome: Outcome };

function counter(n: number) {
    if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid LLM usage counter');
    return n;
}
function counters(data: Counters): Counters {
    const copy: Counters = {};
    for (const key of [...outcomes, 'durationMs', 'requests'] as const)
        if (data[key] !== undefined) copy[key] = counter(data[key]);
    for (const key of metrics) {
        const value = data[key];
        if (value !== undefined) copy[key] = { reported: counter(value.reported), tokens: counter(value.tokens) };
    }
    return copy;
}

interface ModelUsage {
    issueInsights?: Counters;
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
            return { provider, name, model, inputTokens, outputTokens, requests, incompleteUsage,
                ...(row.issueInsights !== undefined && { issueInsights: counters(row.issueInsights) }) };
        });
    }

    record: RecordChatUsage = usage => this.add(usage);

    recordInsights(provider: string, name: string, model: string, analysis: Analysis) {
        this.add({ provider, name, model, ...analysis }, analysis);
    }

    insights() {
        return this.readModels().flatMap(({ provider, model, issueInsights }) =>
            issueInsights ? [{ provider, model, operation: 'issue-insights', ...issueInsights }] : []);
    }

    private add({ provider, name, model, inputTokens, outputTokens }: Parameters<RecordChatUsage>[0], analysis?: Analysis) {
        try {
            const models = this.readModels();
            const existing = models.find(row => row.provider === provider && row.model === model);
            const totals: ModelUsage = {
                provider, name, model,
                inputTokens: (existing?.inputTokens ?? 0) + (inputTokens ?? 0),
                outputTokens: (existing?.outputTokens ?? 0) + (outputTokens ?? 0),
                requests: (existing?.requests ?? 0) + 1,
                incompleteUsage: (existing?.incompleteUsage ?? 0) + Number(inputTokens === undefined || outputTokens === undefined),
            };
            if (![totals.inputTokens, totals.outputTokens, totals.requests].every(Number.isSafeInteger))
                throw Error('LLM usage exceeds supported range');
            if (analysis) {
                const c = existing?.issueInsights ?? {};
                c.requests = (c.requests ?? 0) + 1;
                c.durationMs = (c.durationMs ?? 0) + analysis.durationMs;
                c[analysis.outcome] = (c[analysis.outcome] ?? 0) + 1;
                for (const key of metrics) {
                    const value = analysis[key];
                    if (value === undefined) continue;
                    const entry = c[key] ??= { reported: 0, tokens: 0 };
                    entry.reported++;
                    entry.tokens += value;
                }
                totals.issueInsights = counters(c);
            }
            if (existing) Object.assign(existing, totals);
            else models.push(totals);
            this.store.write(file, { version: 1, models });
        } catch {
            // A storage failure must not discard a valid completion or trigger a retry.
            if (!this.trackingInterrupted) console.warn('Could not save LLM token statistics.');
            this.trackingInterrupted = true;
        }
    }

    snapshot() {
        const models = this.readModels().map(({ issueInsights, ...row }) => row).sort((a, b) => a.name.localeCompare(b.name) || a.model.localeCompare(b.model));
        return { models, trackingInterrupted: this.trackingInterrupted };
    }
}
