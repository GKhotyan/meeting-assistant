import { createHash, createHmac, randomBytes } from 'node:crypto';
import { PluginRouteConflict, type MeetingPluginRoute, type PlannedAutomationStep, type PluginContext, type SummarySnapshot } from '../../plugin-sdk';
import { jiraClient, meetingCommentField, savedConnection } from './client';
import type { createMeetingIssues, Issue } from './meeting-issues';
import { summaryAdditions } from './summary-additions';

export const prepareIssueUpdates = {
    id: 'prepare-issue-updates',
    title: 'Prepare Jira updates',
    choices: [
        { id: 'comment', title: 'Jira comment' },
        { id: 'custom-field', title: 'Jira custom field' },
    ],
} as const satisfies PlannedAutomationStep;

export type JiraIssueUpdateDestination =
    | { readonly kind: 'comment' }
    | { readonly kind: 'custom-field'; readonly fieldId: string };

/** A local draft derived from one saved summary and its previously fetched Jira issues. */
export interface JiraIssueUpdateDraft {
    readonly meetingId: string;
    readonly summaryCreatedAt: string;
    readonly issues: readonly {
        readonly issueKey: string;
        readonly text: string;
        /** Absent in older saved previews. */
        readonly evidence?: string;
    }[];
}

export interface JiraIssueUpdatePlan extends JiraIssueUpdateDraft {
    readonly destination: JiraIssueUpdateDestination;
}

type Sources = ReturnType<ReturnType<typeof createMeetingIssues>['savedSources']>;
type Source = Sources[number];
type Completed = { status: 'completed'; version: string; draft: JiraIssueUpdateDraft };
// Keep one successful snapshot, never a chain of previous attempts.
type State = Completed | ({ version: string; previous?: Completed } & (
    { status: 'running' } | { status: 'failed' | 'interrupted'; error: string }
));
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const publishKey = randomBytes(32);
export const draftKey = (meetingId: string, sourceId: string) => 'issue-update-draft-' + digest(JSON.stringify([meetingId, sourceId]));
const issueVersion = (key: string, title: string, status: string | null, description: string, url: string) =>
    digest(JSON.stringify([key, title, status, description, url]));

interface SummaryDraft {
    inputs: { issueKey: string; url: string; version: string }[];
    issues: JiraIssueUpdateDraft['issues'];
}

function draftInput(summary: SummarySnapshot | undefined, source: Source) {
    if (!summary?.text.trim() || !source.result) return;
    const issues = source.result.issues.filter(issue => !issue.descriptionTruncated)
        .map(({ key, summary: title, status, description }) => ({ issueKey: key, title, status, description }));
    return {
        summary, issues,
        // Keep the original cache key. Transcript freshness can change independently.
        version: digest(JSON.stringify([{ text: summary.text, createdAt: summary.createdAt }, source.result])),
        skipped: source.result.unavailable.length + source.result.issues.length - issues.length,
    };
}
type DraftInput = NonNullable<ReturnType<typeof draftInput>>;

const invalidDraft = () => new PluginRouteConflict('The AI response contained invalid Jira updates. Try preparing the preview again.');

function validateRows(value: unknown, summary: string, keys: Set<string>): JiraIssueUpdateDraft['issues'] {
    const rows = (value as { issues?: unknown } | null)?.issues;
    if (!Array.isArray(rows) || rows.length > keys.size) throw invalidDraft();
    return rows.map(row => {
        if (!row || typeof row.issueKey !== 'string' || !keys.delete(row.issueKey) ||
            typeof row.text !== 'string' || !row.text.trim() || row.text.length > 4000 ||
            typeof row.evidence !== 'string' || !/[\p{L}\p{N}]/u.test(row.evidence) || row.evidence.length > 4000 ||
            !summary.includes(row.evidence)) throw invalidDraft();
        return { issueKey: row.issueKey, text: row.text.trim(), evidence: row.evidence };
    });
}

function fromSummary(summary: SummarySnapshot, meetingId: string, issues: Issue[]) {
    const data = summary.pluginOutput?.data as SummaryDraft | undefined;
    if (!Array.isArray(data?.inputs) || !Array.isArray(data.issues)) return;
    const matched = new Map<string, { version: string; current: string }>();
    for (const issue of issues) {
        const input = data.inputs.find(item => item?.issueKey === issue.key && item.url === issue.url);
        if (input) matched.set(issue.key, { version: input.version,
            current: issue.descriptionTruncated ? '' : issueVersion(issue.key, issue.summary, issue.status, issue.description, issue.url) });
    }
    if (!matched.size) return;
    try {
        const keys = new Set(data.inputs.map(input => input.issueKey));
        const rows = validateRows(data, summary.text, keys).filter(row => matched.has(row.issueKey));
        const draft = { meetingId, summaryCreatedAt: summary.createdAt, issues: rows };
        const stale = [...matched.values()].some(({ version, current }) => version !== current);
        const partial = issues.some(issue => !issue.descriptionTruncated && !matched.has(issue.key));
        return { draft, stale, partial, status: stale ? 'stale' : 'completed' };
    } catch { return; }
}

export function createIssueUpdates(issues: Pick<ReturnType<typeof createMeetingIssues>, 'savedSources'>,
    transport: typeof fetch, onActivity?: (id: string, busy: boolean) => void) {
    const interrupted = 'Preview preparation was interrupted. The provider may have processed and charged for the request. No automatic retry was made.';
    const publishing = new Set<string>();

    function saved(context: PluginContext, key: string, version?: string) {
        const state = context.storage.read(key) as State | undefined;
        const previous = state?.status === 'completed' ? state : state?.previous;
        const stale = !!previous && previous.version !== version;
        const result = { previous, stale, draft: version ? previous?.draft : undefined };
        if (previous && !stale) return { ...result, status: 'completed' };
        if (state?.status === 'running' && state.version === version)
            return { ...result, status: 'failed', error: interrupted };
        if ((state?.status === 'failed' || state?.status === 'interrupted') && state.version === version)
            return { ...result, status: 'failed', error: state.error };
        return { ...result, status: stale ? 'stale' : 'idle' };
    }

    function sourceDraft(context: PluginContext, meetingId: string, summary: SummarySnapshot | undefined, source: Source,
        additions: ReadonlyMap<string, string>) {
        const input = draftInput(summary, source);
        if (summary && additions.size) {
            const rows = (source.result?.issues ?? []).flatMap(issue => {
                const text = additions.get(issue.key);
                return text ? [{ issueKey: issue.key, text, evidence: text }] : [];
            });
            const draft = { meetingId, summaryCreatedAt: summary.createdAt, issues: rows };
            const state = { draft, stale: false, status: 'completed' };
            return { input, state, copied: true };
        }
        const state = saved(context, draftKey(meetingId, source.id), input?.version);
        const integrated = summary?.pluginOutput && fromSummary(summary, meetingId, source.result?.issues ?? []);
        return { input, state: integrated || state, copied: false };
    }

    function publications(context: PluginContext, meetingId: string, source: Source, summary: SummarySnapshot | undefined,
        preview: ReturnType<typeof sourceDraft>) {
        const { input, state, copied } = preview;
        if (!summary || summary.stale || summary.processing || !input ||
            state.stale || state.status !== 'completed') return [];
        const connection = savedConnection(context);
        if (!connection) return [];
        return (state.draft?.issues ?? []).flatMap(row => {
            const issue = source.result?.issues.find(issue => issue.key === row.issueKey);
            if (!issue || (!copied && issue.descriptionTruncated) || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 4000)
                return [];
            const issueKey = issue.url.slice((connection.baseUrl + '/browse/').length);
            if (issue.url !== connection.baseUrl + '/browse/' + issueKey || !/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(issueKey))
                return [];
            const destination = { url: issue.url, issueKey, field: meetingCommentField.name };
            const formVersion = createHmac('sha256', publishKey).update(JSON.stringify([
                meetingId, source.id, input.version, row, destination, meetingCommentField.id, connection,
            ])).digest('hex');
            return [{ issueKey: row.issueKey, text: row.text, connection, destination, formVersion }];
        });
    }

    function status(context: PluginContext, meetingId: string) {
        const summary = context.summaries.get(meetingId);
        const additions = summaryAdditions(summary?.text ?? '');
        const copiedFromSummary = additions.size > 0;
        const includedWithSummary = copiedFromSummary || !!summary?.pluginOutput;
        const sources = issues.savedSources(context, meetingId).map(source => {
            const preview = sourceDraft(context, meetingId, summary, source, additions);
            const { input, state } = preview;
            const publish = publications(context, meetingId, source, summary, preview)
                .map(({ issueKey, destination, formVersion }) => ({ issueKey, destination, formVersion }));
            return {
                id: source.id, title: source.title,
                ready: copiedFromSummary ? !!source.result?.issues.length : !!input?.issues.length,
                skipped: copiedFromSummary ? source.result?.unavailable.length ?? 0 : input?.skipped ?? 0,
                status: state.status, stale: state.stale,
                ...(state.draft && { draft: state.draft }),
                ...('error' in state && { error: state.error }),
                ...('partial' in state && { partial: state.partial }),
                ...(publish.length && { publish }),
            };
        });
        return {
            summaryStale: Boolean(summary?.stale), hasSummary: Boolean(summary?.text.trim()), busy: false,
            ...(summary?.processing && { summaryProcessing: true }),
            ...(copiedFromSummary && { copiedFromSummary }),
            ...(includedWithSummary && { includedWithSummary }), sources };
    }

    async function publish(context: PluginContext, meetingId: string, signal: AbortSignal, request: unknown) {
        const refresh = () => new PluginRouteConflict('Refresh the Jira update preview and review the issue and field again.');
        const { source: sourceId, issueKey, formVersion } = (request ?? {}) as Record<string, unknown>;
        if (typeof sourceId !== 'string' || typeof issueKey !== 'string' || typeof formVersion !== 'string' ||
            Object.keys(request as object).some(key => !['source', 'issueKey', 'formVersion'].includes(key))) throw refresh();
        const reviewed = () => {
            const summary = context.summaries.get(meetingId);
            const source = issues.savedSources(context, meetingId).find(item => item.id === sourceId);
            const candidate = source && publications(context, meetingId, source, summary,
                sourceDraft(context, meetingId, summary, source, summaryAdditions(summary?.text ?? '')))
                .find(item => item.issueKey === issueKey);
            if (!candidate || candidate.formVersion !== formVersion) throw refresh();
            return candidate;
        };
        const selection = reviewed();
        const { url, issueKey: canonicalKey } = selection.destination;
        if (publishing.has(url)) throw new PluginRouteConflict('An update is already being sent to this Jira issue.');
        publishing.add(url);
        onActivity?.(meetingId, true);
        try {
            const client = jiraClient(transport, selection.connection, signal);
            const id = await client.emptyMeetingCommentIssue(canonicalKey);
            reviewed();
            await client.setMeetingComment(id, selection.text);
            return { sent: true };
        } finally {
            publishing.delete(url);
            onActivity?.(meetingId, false);
        }
    }

    const routes: MeetingPluginRoute[] = [
        { path: 'issue-updates', handle: status },
        { path: 'issue-updates', method: 'POST', acceptsInput: true, handle() {
            throw new PluginRouteConflict('Jira updates are read from the saved summary. Refresh the preview.');
        } },
        { path: 'publish-issue-update', method: 'POST', acceptsInput: true, timeoutMs: 16000, handle: publish },
    ];
    return { routes };
}
