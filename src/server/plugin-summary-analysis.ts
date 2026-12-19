import { untilCancelled } from '../core/work-lifecycle';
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
        const selection = createHash('sha256').update(JSON.stringify([meetingId, summary, revision])).digest('hex');
        const confirmation = revision && revision === summary.connectionRevision ? undefined : selection;
        return { provider, effort, destination: { endpoint, model, confirmation, selection } };
    }

    // A deleted or unreadable profile invalidates the form but leaves saved previews readable.
    function available(meetingId: string) {
        try { return resolve(meetingId); }
        catch { return; }
    }

    return {
        destination: meetingId => available(meetingId)?.destination,
        generate(meetingId, instructions, input, signal, confirmation, selection) {
            signal.throwIfAborted();
            // Fail synchronously so the route can still return 409 before starting the background job.
            const target = available(meetingId);
            if (!target || (selection !== undefined && selection !== target.destination.selection))
                throw new PluginRouteConflict('Refresh the form and review the current AI destination.');
            if (target.destination.confirmation !== confirmation)
                throw new PluginRouteConflict('Review and confirm the current AI destination before preparing updates.');
            return requestText(target, instructions, input, signal);
        },
    };

    async function requestText(target: NonNullable<ReturnType<typeof resolve>>, instructions: string, input: string, signal: AbortSignal) {
        const { provider, effort, destination: { model } } = target;
        try {
            const { contextTokens, outputTokens } = provider.describe(model, effort);
            const budget = Math.min(256 * 1024, contextTokens - outputTokens - 2048);
            if (Buffer.byteLength(instructions) + Buffer.byteLength(input) > budget)
                throw new PluginRouteConflict('The saved summary and Jira issue descriptions exceed this model’s input limit.');
            const result = await untilCancelled(provider.generate({
                model, effort, apiKey: settings.key(provider.id), signal,
                messages: [{ role: 'system', content: instructions }, { role: 'user', content: input }],
            }), signal);
            return result.text;
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ProviderError)
                throw new PluginRouteConflict('The summary provider could not prepare Jira updates. Check AI settings and provider access.');
            throw error;
        }
    }
}
