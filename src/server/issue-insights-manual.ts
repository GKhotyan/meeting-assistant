import { PluginRouteConflict } from '../plugin-sdk';
import type { InsightsLifecycle } from '../plugins/issue-insights/backend';
import type { ErrorCode, Reply } from '../infrastructure/storage/issue-insights/contracts';
import type { createInsightsHost } from './issue-insights-host';
import type { AnalysisServices } from './issue-insights-analysis';

const messages: Partial<Record<ErrorCode, string>> = {
    denied: 'Check the meeting project, Jira connection and Jira Analytics permissions.',
    disabled: 'Enable Issue Insights, Jira Integration and Jira Analytics to extract observations.',
    missing: 'Check the saved transcript and configured AI provider.',
    invalid: 'Check the selected model and reasoning effort.',
    stale: 'The reviewed inputs changed. Review the extraction settings again.',
    busy: 'Another operation is in progress. Reopen Issue Insights to check its status.',
    conflict: 'The meeting changed. Reopen Issue Insights to review it.',
    space: 'Free some storage space before trying again.',
};
async function value<T>(reply: Reply<T>) {
    const result = await reply;
    if (!result.ok) throw new PluginRouteConflict(messages[result.code] ?? 'Issue Insights is unavailable. Reopen it to try again.');
    return result.value;
}

export function manualExtraction(api: ReturnType<typeof createInsightsHost>['api'],
    projectId: (mid: string) => string | undefined, ai: AnalysisServices['ai'], llm: AnalysisServices['llm'],
    hasTranscript: (mid: string) => boolean): Pick<InsightsLifecycle, 'status' | 'preview' | 'start'> {
    async function key(mid: string, signal: AbortSignal) {
        const project = projectId(mid);
        if (!project) throw new PluginRouteConflict('Assign this meeting to a project with a Jira Analytics binding.');
        if (!hasTranscript(mid)) throw new PluginRouteConflict('Transcribe this meeting before extracting observations.');
        return { mid, signal, access: await value(api.access(project, signal, true)) };
    }
    return {
        async status(mid, signal) {
            const p = await key(mid, signal);
            const state = await value(api.getProcessingState(p));
            const { provider, providers } = ai.metadata();
            const options = Object.entries(providers).filter(([, p]) => p.configured).map(([id, prefs]) => {
                const model = llm.get(id);
                return { id, name: model.name, model: prefs.model, effort: prefs.effort, fixed: !!model.destination?.model };
            });
            const { latest, saved } = state;
            let counts;
            if (saved && latest?.status !== 'running') {
                const detail = await api.getMeetingResult(p);
                if (detail.ok && detail.value.saved?.run === saved.run && detail.value.effective) {
                    const { mentions, observations } = detail.value.effective;
                    const links = new Map(mentions.map(m => [m.ref, m.resolution.issueId]));
                    const ids = observations.map(o => links.get(o.ref));
                    counts = { observations: observations.length, issues: new Set(ids.filter(Boolean)).size,
                        unlinked: ids.filter(id => !id).length, blockers: observations.filter(o => o.kind === 'blocker').length,
                        decisions: observations.filter(o => o.kind === 'decision').length, risks: observations.filter(o => o.kind === 'risk').length };
                } else if (!detail.ok) {
                    if (detail.code !== 'denied' && detail.code !== 'too-large')
                        throw new PluginRouteConflict('Could not read the saved result. Reopen Issue Insights to try again.');
                    // Meeting metadata has a separate grant from the complete observation packet.
                    await value(api.getProcessingState(p));
                }
            }
            return { provider, options, latest: latest?.status, error: latest?.error, fresh: state.fresh.state,
                saved: saved && { model: saved.profile.model, counts,
                    durationMs: latest?.run === saved.run && latest.endedMs ? latest.endedMs - latest.startedMs : undefined } };
        },
        async preview(mid, signal, { force, ...selection }) {
            const p = await key(mid, signal);
            const { state, candidates, approximateInputTokens, excluded, shortened, additional, screenCoverage, jira,
                formVersion, destination, reusable, efforts, previous } = await value(api.previewAnalysis({ ...p, selection, force }));
            return { state, candidates, approximateInputTokens, excluded, shortened, additional, screenCoverage, jira,
                formVersion, destination, reusable, efforts, saved: !!previous.saved, running: previous.latest?.status === 'running' };
        },
        async start(mid, signal, { force, ...selection }, formVersion) {
            const p = await key(mid, signal);
            let accepted!: () => void;
            const admission = new Promise<void>(resolve => { accepted = resolve; });
            // Keep the host-owned job alive after the short plugin route returns.
            const controller = new AbortController();
            const cancel = () => controller.abort();
            signal.throwIfAborted();
            signal.addEventListener('abort', cancel, { once: true });
            try {
                const finished = value(api.startAnalysis({ ...p, signal: controller.signal, selection, force, formVersion }, () => {
                    signal.removeEventListener('abort', cancel);
                    accepted();
                }));
                const result = await Promise.race([admission, finished]);
                return { action: result?.action ?? 'processing' };
            } finally { signal.removeEventListener('abort', cancel); }
        },
    };
}
