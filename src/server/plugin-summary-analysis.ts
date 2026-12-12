import { PluginRouteConflict, type SummaryTextAnalysis } from '../plugin-sdk';
import { createHash } from 'node:crypto';
import { summaryConnectionRevision, type Summaries } from '../core/summary/service';
import type { AISettings } from '../infrastructure/settings/ai';
import type { LLMProviders } from '../providers/llm/types';
import { ProviderError } from '../providers/errors';

export function createPluginSummaryAnalysis(
    summaries: Pick<Summaries, 'get'>, settings: AISettings, providers: LLMProviders,
): SummaryTextAnalysis {
    function resolve(meetingId: string) {
        const summary = summaries.get(meetingId).result;
        if (!summary) return;
        const provider = providers.get(summary.provider);
        if (!provider.destination || !provider.availability().configured) return;
        const { endpoint, model = summary.model } = provider.destination;
        const effort = summary.effort ?? 'default';
        const revision = summaryConnectionRevision(provider, model, effort);
        const confirmation = revision && revision === summary.connectionRevision ? undefined :
            createHash('sha256').update(JSON.stringify([meetingId, summary, revision])).digest('hex');
        return { provider, effort, destination: { endpoint, model, confirmation } };
    }

    return {
        destination(meetingId) {
            // Saved previews remain readable even when the profile is no longer available.
            try { return resolve(meetingId)?.destination; }
            catch { return; }
        },
        async generate(meetingId, instructions, input, signal, confirmation) {
            signal.throwIfAborted();
            try {
                const target = resolve(meetingId);
                if (!target) throw new PluginRouteConflict('Configure the saved summary provider in AI settings.');
                const { provider, effort, destination } = target;
                if (destination.confirmation !== confirmation)
                    throw new PluginRouteConflict('Review and confirm the current AI destination before preparing updates.');
                const { model } = destination;
                const { contextTokens, outputTokens } = provider.describe(model, effort);
                const budget = Math.min(256 * 1024, contextTokens - outputTokens - 2048);
                if (Buffer.byteLength(instructions) + Buffer.byteLength(input) > budget)
                    throw new PluginRouteConflict('The saved summary and Jira issue descriptions exceed this model’s input limit.');
                const result = await provider.generate({
                    model, effort, apiKey: settings.key(provider.id), signal,
                    messages: [{ role: 'system', content: instructions }, { role: 'user', content: input }],
                });
                return result.text;
            } catch (error) {
                signal.throwIfAborted();
                if (error instanceof ProviderError)
                    throw new PluginRouteConflict('The summary provider could not prepare Jira updates. Check AI settings and provider access.');
                throw error;
            }
        },
    };
}
