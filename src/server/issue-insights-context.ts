import type { AdditionalReader } from '../plugins';
import { linkedIssueRestrictions } from './jira-analytics-storage';
import { ensure } from '../infrastructure/storage/issue-insights/errors';
import type { jiraCardAccess } from './jira-card-access';
import type { Scope, Source } from '../infrastructure/storage/issue-insights/contracts';
import { digest } from '../infrastructure/storage/issue-insights/validation';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';
import { readAiScreenFramesV1 } from '../plugins/ai-screen-analysis';
import { readJiraMeetingIssuesV1, readJiraProjectLinkV1 } from '../plugins/jira';

type Account = { baseUrl: string; email: string };
type IssueMap = {
    projectKey: string; linkedRevision?: string; denied: ReadonlySet<string>;
    issues: ReadonlyMap<string, string>; titles: ReadonlyMap<string, string>;
};
export type Permission = IssueMap & { assertCurrent(): void };
export type InsightContext = ReturnType<typeof createInsightContext>['forScope'];

export function createInsightContext(storage: ScopedStore, restrictions: ReturnType<typeof jiraCardAccess>['read'], active: (id: string) => boolean,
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

    function linked(mid: string) {
        const target = active('jira') && meetingProof?.(mid)?.scope;
        if (!target) return;
        const { localProjectId: localProject, site, projectId: jiraProject, connectionId, linkRevision, projectKey } = target;
        const { scopeRev, denied, available } = linkedIssueRestrictions(storage,
            { maProjectId: localProject, site, jiraProjectId: jiraProject, connectionId }, linkRevision);
        return { scope: { localProject, site, jiraProject, connectionId, scopeRev }, denied,
            available: active('jira-analytics') ? available : undefined,
            linkedRevision: linkRevision, projectKey, version: target.scopeVersion };
    }

    function restrict(scope: Scope, permission: IssueMap & { assertCurrent?(): void }): Permission {
        const read = () => restrictions({ connectionId: scope.connectionId, projectId: scope.jiraProject });
        const blocked = read();
        const assertCurrent = () => {
            permission.assertCurrent?.();
            const now = read();
            ensure(now.size === blocked.size && [...now].every(v => blocked.has(v)), 'denied');
        };
        if (!blocked.size) return { ...permission, assertCurrent };
        const issues = new Map(permission.issues);
        const denied = new Set([...permission.denied, ...blocked]);
        for (const [id, key] of issues) if (blocked.has(id) || blocked.has(key)) {
            denied.add(id);
            issues.delete(id);
        }
        return { ...permission, issues, denied, assertCurrent };
    }

    function forScope(scope: Scope, permission: Permission) {
        const permitted = new Set(permission.issues.values());
        const owner = account();
        const project = projectKey(scope);
        return {
            projectKey: () => active('jira') ? project : undefined,
            saved(mid: string, keys?: readonly string[]) {
                const context: Pick<Source, 'screen' | 'frames' | 'jira' | 'additional'> = screen(mid);
                if (!owner || owner.baseUrl !== scope.site || !active('jira')) return context;
                // The selected search can supply meeting candidates and display data.
                const saved = additional?.(mid);
                if (saved && saved.localProjectId === scope.localProject && saved.site === scope.site &&
                    saved.projectId === scope.jiraProject && saved.connectionId === scope.connectionId &&
                    saved.linkRevision === permission.linkedRevision && saved.projectKey === permission.projectKey) {
                    const issues = saved.issues.filter(({ id, key }) => !permission.denied.has(id) && !permission.denied.has(key) &&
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
                                if (permission.denied.has(id) || permission.denied.has(key)) return false;
                                if (permitted.has(key) || permission.issues.has(id)) return permission.issues.get(id) === key;
                                return !context.additional?.issues.some(i => i.key === key && i.id !== id);
                            });
                        if (issues.length) context.jira = [...(context.jira ?? []), ...issues];
                    } catch { /* A damaged snapshot cannot establish context for this source. */ }
                }
                // Conflicting signed cards cannot establish an identity by ordering.
                if (context.jira) {
                    const rows = context.jira;
                    context.jira = rows.filter(({ key, identity }) => !identity ||
                        !rows.some(row => row.key === key && row.identity && row.identity.id !== identity.id));
                }
                return context;
            },
        };
    }
    return { linked, restrict, forScope };
}

// Detached meeting projection. Adding a local ID never mutates the project reader.
export function meetingIssues(permission: Permission, source: Pick<Source, 'jira' | 'additional'>): Pick<Permission, 'issues' | 'titles'> {
    if (!source.jira?.some(row => row.identity) && !source.additional?.issues.length) return permission;
    const issues = new Map(permission.issues), titles = new Map(permission.titles);
    function add(id: string, key: string, summary: string) {
        if (issues.has(id)) return;
        issues.set(id, key);
        if (summary) titles.set(id, summary);
    }
    for (const row of source.jira ?? []) if (row.identity) add(row.identity.id, row.key, row.summary);
    for (const row of source.additional?.issues ?? []) add(row.id, row.key, row.summary);
    return { issues, titles };
}
