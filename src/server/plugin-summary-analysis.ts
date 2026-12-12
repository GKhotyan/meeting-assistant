import { PluginRouteConflict, type SummaryTextAnalysis } from '../plugin-sdk';
import type { Summaries } from '../core/summary/service';
import type { AISettings } from '../infrastructure/settings/ai';
import type { LLMProviders } from '../providers/llm/types';
import { ProviderError } from '../providers/errors';

export function createPluginSummaryAnalysis(
    summaries: Pick<Summaries, 'get'>, settings: AISettings, providers: LLMProviders,
): SummaryTextAnalysis {
    return {
        async generate(meetingId, instructions, input, signal) {
            signal.throwIfAborted();
            const summary = summaries.get(meetingId).result;
            if (!summary) throw new PluginRouteConflict('Generate a meeting summary first.');
            try {
                const provider = providers.get(summary.provider);
                if (!provider.availability().configured)
                    throw new PluginRouteConflict('Configure the provider used for the saved summary in AI settings.');
                const { model, effort = 'default' } = summary;
                const { contextTokens, outputTokens } = provider.describe(model, effort);
                const budget = Math.min(256 * 1024, contextTokens - outputTokens - 2048);
                if (Buffer.byteLength(instructions) + Buffer.byteLength(input) > budget)
                    throw new PluginRouteConflict('The saved summary and Jira issue descriptions exceed this model’s input limit.');
                const result = await provider.generate({
                    model, effort, apiKey: settings.key(summary.provider), signal,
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
