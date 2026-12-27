/** Read-only Jira Cloud port. No settings access, generic query or transport. */
export interface JiraNamedValue { id: string; name: string }
export interface JiraProject extends JiraNamedValue { key: string }
export interface JiraProjectLink extends JiraProject { site: string; revision: string }
export interface JiraProjectDescription {
    state: 'unconfigured' | 'unlinked' | 'invalid-link' | 'site-mismatch' | 'linked';
    site?: string;
    connectionId?: string;
    linkedProject?: JiraProjectLink;
}

export type JiraProjectSelection =
    | { source: 'linked'; id: string; revision: string }
    | { source: 'key'; key: string }
    | { source: 'analytics'; id: string; key: string; revision: string };

export interface JiraProjectForm {
    site: string;
    connectionId: string;
    project: { key: string; id?: string; name?: string };
    formVersion: string;
}

export type JiraReadFailure =
    | 'project-missing' | 'unconfigured' | 'invalid-connection' | 'invalid-link' | 'site-mismatch'
    | 'link-changed' | 'connection-changed' | 'stale-form' | 'invalid-input' | 'project-unverified'
    | 'wrong-project' | 'unverified-issue' | 'http' | 'network' | 'aborted' | 'timeout'
    | 'invalid-response' | 'response-too-large';

export class JiraReadError extends Error {
    constructor(readonly code: JiraReadFailure, readonly status?: number, readonly retryAfterMs?: number,
        readonly movedIds?: readonly string[]) {
        super(code);
    }
}

export interface JiraIssueType extends JiraNamedValue { subtask?: boolean; hierarchyLevel?: number }
export interface JiraStatus extends JiraNamedValue { category?: JiraNamedValue & { key: string } }
export interface JiraPriority extends JiraNamedValue { statusColor?: string }
export interface JiraProjectIssue {
    id: string;
    key: string;
    projectId: string;
    summary: string;
    type: JiraIssueType;
    status: JiraStatus;
    priority?: JiraPriority | null;
    resolution?: JiraNamedValue | null;
    createdMs: number;
    updatedMs: number;
}
export interface JiraStatusChange {
    historyId: string;
    itemIndex: number;
    atMs: number;
    fromId: string | null;
    toId: string | null;
    fromLabel?: string;
    toLabel?: string;
}
export interface JiraOffset { startAt: number; maxResults: number }
export interface JiraOffsetPage<T> extends JiraOffset { values: T[]; isLast?: boolean; total?: number }
export interface JiraCursor { nextPageToken?: string; maxResults: number }
/** Caller supplies calendar bounds (YYYY-MM-DD) including any timezone padding. */
export type JiraSearch = JiraCursor & { start: string; statusIds?: readonly string[] } &
    ({ mode: 'changed'; end: string } | { mode: 'updated' });
export interface JiraIssuePage {
    issues: JiraProjectIssue[];
    isLast: boolean;
    nextPageToken?: string;
    warningCount: number;
}

export interface JiraIssueBatch {
    issues: JiraProjectIssue[];
    issueErrors: string[];
    /** In access mode, every requested ID appears once in issues or unresolved. */
    unresolved?: { id: string; reason: 'moved' | 'unavailable' | 'missing' | 'issue-error' }[];
}

export interface JiraProjectSession {
    assertCurrent(): void;
    /** Call first to verify access and pin the canonical Jira project ID. */
    project(signal: AbortSignal): Promise<JiraProject>;
    types(signal: AbortSignal, level?: 1): Promise<JiraIssueType[]>;
    statuses(signal: AbortSignal): Promise<(JiraIssueType & { statuses: JiraStatus[] })[]>;
    prioritiesPage(page: JiraOffset, signal: AbortSignal): Promise<JiraOffsetPage<JiraPriority>>;
    resolutionsPage(page: JiraOffset, signal: AbortSignal): Promise<JiraOffsetPage<JiraNamedValue>>;
    searchPage(search: JiraSearch, signal: AbortSignal): Promise<JiraIssuePage>;
    issuesBatch(issueIds: readonly string[], signal: AbortSignal, mode?: 'access' | 'individual'): Promise<JiraIssueBatch>;
    /** Both history methods require issue membership verified by searchPage or issuesBatch in this session. */
    statusChangesPage(page: JiraCursor & { issueIds: readonly string[] }, signal: AbortSignal): Promise<{
        issueChangeLogs: { issueId: string; events: JiraStatusChange[] }[];
        nextPageToken?: string;
    }>;
    /** Each raw history ID aligns with a values entry, even when it contains no status changes. */
    issueChangesPage(page: JiraOffset & { issueId: string }, signal: AbortSignal): Promise<
        JiraOffsetPage<JiraStatusChange[]> & { historyIds: string[] }
    >;
}

export interface JiraProjectReader {
    describe(projectId: string): JiraProjectDescription;
    prepare(projectId: string, selection: JiraProjectSelection): JiraProjectForm;
    open(projectId: string, selection: JiraProjectSelection, formVersion: string): JiraProjectSession;
}
