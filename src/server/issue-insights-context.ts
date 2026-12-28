import type { AdditionalReader } from '../plugins';
import type { LocalIssueReader } from '../plugins/jira-analytics/backend';
import type { Scope, Source } from '../infrastructure/storage/issue-insights/contracts';
import { digest } from '../infrastructure/storage/issue-insights/validation';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';
import { readAiScreenFramesV1 } from '../plugins/ai-screen-analysis';
import { readJiraMeetingIssuesV1, readJiraProjectLinkV1 } from '../plugins/jira';

type Account = { baseUrl: string; email: string };
export type InsightContext = ReturnType<typeof createInsightContext>;

export function createInsightContext(storage: Pick<ScopedStore, 'read'>, active: (id: string) => boolean,
    account: () => Account | undefined, additional?: (mid: string) => ReturnType<AdditionalReader['read']>,
    meetingProof?: AdditionalReader['meetingProof']) {
    const read = (key: string) => storage.read(['plugins', 'jira', key + '.json']);

    function projectKey(scope: Scope) {
        try {
            const link = readJiraProjectLinkV1(read, scope.localProject);
            if (!link) return ''; // Jira recognizes explicit keys without a project link.
            if (link.site === scope.site && link.id === scope.jiraProject) return link.key;
        } catch { /* Do not infer a key from an unreadable link. */ }
    }

    function screen(mid: string): Pick<Source, 'screen' | 'frames'> {
        if (!active('ai-screen-analysis')) return {};
        try {
            const report = readAiScreenFramesV1(storage, mid);
            if (!report) return {};
            const sourceVersion = digest('ai-screen-analysis', mid, report);
            return {
                screen: { processed: report.processed, total: report.total, sourceVersion },
                frames: report.frames.map(({ issueKey, number, capturedAtMs, endCaptureMs, audioOffsetMs }) =>
                    ({ issueKey, frameRef: String(number), capturedAtMs, endCaptureMs, audioOffsetMs, sourceVersion })),
            };
        } catch { return {}; }
    }

    // Analytics checks the account and project link again on every use of this grant.
    return (scope: Scope, permission: Awaited<ReturnType<LocalIssueReader>>) => {
        const permitted = new Set(permission.issues.values());
        const owner = account();
        const project = projectKey(scope);
        return {
            projectKey: () => active('jira') ? project : undefined,
            saved(mid: string, keys?: readonly string[]) {
                const context: Pick<Source, 'screen' | 'frames' | 'jira' | 'additional'> = screen(mid);
                if (!owner || owner.baseUrl !== scope.site || !active('jira')) return context;
                // Search verified these IDs at collection time. They can supply candidate metadata
                // and meeting-local write proof. They never authorize history or edits.
                const saved = additional?.(mid);
                if (saved && saved.localProjectId === scope.localProject && saved.site === scope.site &&
                    saved.projectId === scope.jiraProject && saved.connectionId === scope.connectionId &&
                    saved.linkRevision === permission.linkedRevision && saved.projectKey === permission.projectKey) {
                    const issues = saved.issues.filter(({ id, key }) => !permission.denied.has(id) &&
                        // An old key remains a historical alias after a rename,
                        // unless it now designates a different issue.
                        (!permitted.has(key) || permission.issues.get(id) === key));
                    context.additional = {
                        sourceVersion: saved.fingerprint, origin: saved.origin, mode: saved.mode, receivedAt: saved.receivedAt,
                        coverage: issues.length === saved.issues.length ? saved.status : 'Partial', issues,
                    };
                }
                const proof = meetingProof?.(mid);
                const bound = proof && proof.scope.localProjectId === scope.localProject && proof.scope.site === scope.site &&
                    proof.scope.projectId === scope.jiraProject && proof.scope.projectKey === permission.projectKey &&
                    proof.scope.connectionId === scope.connectionId && proof.scope.linkRevision === permission.linkedRevision
                    ? proof : undefined;
                const screenKeys = [...new Set(context.frames?.map(f => f.issueKey))];
                for (const [source, selection] of [['transcript', keys], ['ai-screen-analysis', screenKeys]] as const) {
                    if (!selection?.length) continue;
                    try {
                        const issues = readJiraMeetingIssuesV1(read, owner, mid, source, selection, bound)
                            .filter(({ key, identity }) => {
                                if (!identity) return permitted.has(key);
                                const { id } = identity;
                                if (permission.denied.has(id)) return false;
                                if (permitted.has(key) || permission.issues.has(id)) return permission.issues.get(id) === key;
                                return !context.additional?.issues.some(i => i.key === key && i.id !== id);
                            });
                        if (issues.length) context.jira = [...(context.jira ?? []), ...issues];
                    } catch { /* A damaged snapshot cannot establish context for this source. */ }
                }
                return context;
            },
        };
    };
}
