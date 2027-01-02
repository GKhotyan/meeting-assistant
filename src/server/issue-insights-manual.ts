import { AppError } from '../core/meetings/types';
import { resolveModel } from '../core/llm-selection';
import { PluginRouteConflict } from '../plugin-sdk';
import type { InsightsLifecycle } from '../plugins/issue-insights/backend';
import type { Access, ErrorCode, Processing, Reply } from '../infrastructure/storage/issue-insights/contracts';
import type { createInsightsHost } from './issue-insights-host';
import type { AnalysisServices } from './issue-insights-analysis';
import { digest } from '../infrastructure/storage/issue-insights/validation';
import { siteUrl } from '../plugins/jira';

function viewVersion(access: Access, { saved, editRev }: Pick<Processing, 'saved' | 'editRev'>) {
    return saved ? digest('observation-view', access.ticket, saved.run, editRev) : null;
}

const messages: Partial<Record<ErrorCode, string>> = {
    denied: 'Check the Jira connection and project link. Fetch the issues again in the Jira tab to confirm access.',
    disabled: 'Enable Issue Insights and Jira Integration to extract observations.',
    missing: 'Check the transcript and API key, or select an available provider in Settings.',
    incomplete: 'Some issues from the saved result are missing. Use Fetch issues on the Jira tab before extracting again.',
    invalid: 'The model, server address or reasoning effort is no longer available. Review Settings and select an available model.',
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
    hasTranscript: (mid: string) => boolean, recordedModel: AnalysisServices['recordedModel']): Pick<InsightsLifecycle, 'status' | 'observations' | 'preview' | 'start'> {
    async function key(mid: string, signal: AbortSignal) {
        const project = projectId(mid);
        if (!project) throw new PluginRouteConflict('Assign this meeting to a project linked to Jira.');
        if (!hasTranscript(mid)) throw new PluginRouteConflict('Transcribe this meeting before extracting observations.');
        return { mid, signal, access: await value(api.meetingAccess(project, mid, signal)) };
    }
    return {
        async status(mid, signal) {
            const p = await key(mid, signal);
            const state = await value(api.getProcessingState({ ...p, view: true }));
            const settings = ai.metadata();
            const { provider, providers } = settings;
            const recorded = recordedModel?.(mid);
            let modelError;
            if (recorded) {
                try { resolveModel(settings, llm, recorded); }
                catch (e) {
                    modelError = e instanceof AppError && e.status < 500 ? e.message : messages.invalid;
                }
            }
            const options = Object.entries(providers).filter(([, p]) => p.configured).map(([id, prefs]) => {
                const model = llm.get(id);
                return { id, name: model.name, model: prefs.model, effort: prefs.effort, fixed: !!model.destination?.model };
            });
            const { latest, saved } = state;
            return { provider, options, modelError, latest: latest?.status, error: latest?.error, fresh: state.fresh.state,
                viewVersion: viewVersion(p.access, state),
                saved: saved && { model: saved.profile.model, counts: state.counts,
                    durationMs: latest?.run === saved.run && latest.endedMs ? latest.endedMs - latest.startedMs : undefined } };
        },
        async observations(mid, signal) {
            const p = await key(mid, signal);
            const view = await value(api.getMeetingObservations(p));
            const { site } = p.access.scope;
            const { issues, titles } = api.meetingObservationAccess(p.access);
            const origin = siteUrl(site);
            const groups = view.groups.map(({ issueId, observations }) => {
                if (issueId === null) return { issue: null, observations };
                const key = issues.get(issueId);
                if (!key) throw new PluginRouteConflict('Issue access changed. Refresh the saved observations.');
                const url = origin === site && /^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key) ?
                    origin + '/browse/' + encodeURIComponent(key) : undefined;
                return { issue: { key, title: titles.get(issueId), url }, observations };
            });
            return { viewVersion: viewVersion(p.access, view), limited: view.limited, groups };
        },
        async preview(mid, signal, { force, ...selection }) {
            const p = await key(mid, signal);
            const { state, candidates, approximateInputTokens, excluded, shortened, additional, screenCoverage, jira,
                formVersion, destination, reusable, efforts, previous } = await value(api.previewAnalysis({ ...p, selection: 'useDefaults' in selection ? undefined : selection, force }));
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
                const finished = value(api.startAnalysis({ ...p, signal: controller.signal, selection: 'useDefaults' in selection ? undefined : selection, force, formVersion }, () => {
                    signal.removeEventListener('abort', cancel);
                    accepted();
                }));
                const result = await Promise.race([admission, finished]);
                return { action: result?.action ?? 'processing' };
            } finally { signal.removeEventListener('abort', cancel); }
        },
    };
}
