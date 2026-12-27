import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
    JiraReadError, type JiraCloudConnection, type JiraCursor, type JiraIssueBatch, type JiraIssueType, type JiraNamedValue,
    type JiraOffset, type JiraOffsetPage, type JiraPriority, type JiraProjectDescription, type JiraProjectIssue,
    type JiraProjectReader, type JiraProjectSelection, type JiraProjectSession, type JiraSearch,
    type JiraStatus, type JiraStatusChange,
} from '../plugin-sdk';
import { jiraRedactor, parseConnection, readJiraProjectLinkV1, requestJiraRead } from '../plugins/jira';

interface Dependencies {
    getConnection(): JiraCloudConnection | undefined;
    projectExists(projectId: string): boolean;
    readScopedValue(key: string): unknown;
    jiraFetch: typeof fetch;
}

const processKey = randomBytes(32);
const idPattern = /^\d{1,32}$/;
const keyPattern = /^[A-Z][A-Z0-9_]{0,127}$/;
function input(ok: unknown): asserts ok {
    if (!ok) throw new JiraReadError('invalid-input');
}
function valid(ok: unknown): asserts ok {
    if (!ok) throw new JiraReadError('invalid-response');
}
function only(value: unknown, keys: string[]) {
    input(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)));
}
function textFilter(config: JiraCloudConnection) {
    const redact = jiraRedactor(config);
    return (text: string) => redact(text).replaceAll(config.email, '[redacted]');
}

function snapshot(deps: Dependencies, projectId: string) {
    input(typeof projectId === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(projectId));
    let exists = false;
    try { exists = deps.projectExists(projectId); } catch { /* Missing or inaccessible local project. */ }
    if (!exists) throw new JiraReadError('project-missing');
    let connection;
    try {
        const saved = deps.getConnection();
        if (saved === undefined) return { description: { state: 'unconfigured' } } as const;
        connection = parseConnection(saved);
    } catch { throw new JiraReadError('invalid-connection'); }
    if (!connection) throw new JiraReadError('invalid-connection');
    const site = connection.baseUrl;
    const connectionId = createHash('sha256').update(JSON.stringify([site, connection.email])).digest('hex');
    const credentialTag = createHmac('sha256', connection.apiToken)
        .update('jira-analytics/credential/v1\0' + connectionId).digest('hex');
    const description: JiraProjectDescription = { site, connectionId, state: 'unlinked' };
    let link;
    try {
        link = readJiraProjectLinkV1(key => {
            if (key !== 'project-' + projectId) throw Error();
            return deps.readScopedValue(key);
        }, projectId);
        if (link && link.site !== site) description.state = 'site-mismatch';
        else if (link) {
            const redact = textFilter(connection);
            if ([link.id, link.key, link.revision].some(value => redact(value) !== value)) throw Error();
            description.state = 'linked';
            description.linkedProject = { ...link, name: redact(link.name) };
        }
    } catch { description.state = 'invalid-link'; }
    return { description, connection, credentialTag, site, connectionId, linkVersion: JSON.stringify(link) };
}

function prepare(deps: Dependencies, projectId: string, selection: JiraProjectSelection) {
    const current = snapshot(deps, projectId);
    if (!current.connection) throw new JiraReadError('unconfigured');
    const { site, connection, connectionId, credentialTag, description, linkVersion } = current;
    if (description.state === 'invalid-link' || description.state === 'site-mismatch') throw new JiraReadError(description.state);
    const link = description.linkedProject;
    input(selection && typeof selection === 'object');
    const source = selection.source;
    let project;
    if (source === 'linked') {
        only(selection, ['source', 'id', 'revision']);
        if (!link || selection.id !== link.id || selection.revision !== link.revision) throw new JiraReadError('link-changed');
        project = { id: link.id, key: link.key, name: link.name };
    } else {
        input(source === 'key' || source === 'analytics');
        only(selection, source === 'key' ? ['source','key'] : ['source','id','key','revision']);
        const key = selection.key;
        input(typeof key === 'string' && keyPattern.test(key) && textFilter(connection)(key) === key);
        if (source === 'analytics') {
            input(typeof selection.id === 'string' && idPattern.test(selection.id) &&
                typeof selection.revision === 'string' && /^[\w-]{1,128}$/.test(selection.revision));
            project = { id: selection.id, key };
        } else project = { key };
    }
    const formVersion = createHmac('sha256', processKey).update(JSON.stringify([
        'jira-project/v1', projectId, connectionId, credentialTag, linkVersion, source, project,
        source === 'key' ? null : selection.revision,
    ])).digest('hex');
    function assertCurrent() {
        const next = snapshot(deps, projectId);
        if (next.credentialTag !== credentialTag) throw new JiraReadError('connection-changed');
        if (next.description.state === 'invalid-link' || next.linkVersion !== linkVersion) throw new JiraReadError('link-changed');
    }
    return { form: { site, connectionId, project, formVersion }, connection, credentialTag, assertCurrent };
}

// The stamp belongs to a verified server session, never to the SDK form or public session.
const stamps = new WeakMap<JiraProjectSession, string>();
export function jiraCredentialTag(session: JiraProjectSession) {
    session.assertCurrent();
    const tag = stamps.get(session);
    if (!tag) throw new JiraReadError('stale-form');
    return tag;
}

export function createJiraProjectReader(deps: Dependencies): JiraProjectReader {
    return {
        describe: projectId => snapshot(deps, projectId).description,
        prepare: (projectId, selection) => prepare(deps, projectId, selection).form,
        open(projectId, selection, formVersion) {
            const { form, connection, credentialTag, assertCurrent } = prepare(deps, projectId, selection);
            if (formVersion !== form.formVersion) throw new JiraReadError('stale-form');
            const session = createSession(deps.jiraFetch, connection, form.project, assertCurrent);
            stamps.set(session, credentialTag);
            return session;
        },
    };
}

function ids(value: readonly string[], max = 100) {
    input(Array.isArray(value) && value.length && value.length <= max);
    const copy = [...value];
    input(copy.every(id => typeof id === 'string' && idPattern.test(id)) && new Set(copy).size === copy.length);
    return copy;
}
function offset({ startAt, maxResults }: JiraOffset) {
    input(Number.isSafeInteger(startAt) && startAt >= 0 && Number.isSafeInteger(maxResults) && maxResults > 0 && maxResults <= 1000);
    return { startAt, maxResults };
}
function cursor({ nextPageToken, maxResults }: JiraCursor, max: number) {
    input(Number.isInteger(maxResults) && maxResults > 0 && maxResults <= max);
    input(nextPageToken === undefined || isToken(nextPageToken));
    return { nextPageToken, maxResults };
}
function isToken(value: unknown): value is string {
    return typeof value === 'string' && /^[^\s\x00-\x1f\x7f]{1,8192}$/.test(value);
}
function calendarDate(value: string) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}
function searchParams(q: JiraSearch): JiraSearch {
    only(q, ['mode','start','end','statusIds','nextPageToken','maxResults']);
    const { start, statusIds, mode } = q;
    input(calendarDate(start));
    const common = { ...cursor(q, 100), start, statusIds: statusIds === undefined ? undefined : ids(statusIds, 1000) };
    if (mode === 'updated') {
        input(!('end' in q));
        return { ...common, mode };
    }
    input(mode === 'changed' && calendarDate(q.end) && start < q.end);
    return { ...common, mode, end: q.end };
}

function object(value: unknown): Record<string, unknown> {
    valid(value && typeof value === 'object' && !Array.isArray(value));
    return value as Record<string, unknown>;
}
function list(value: unknown): unknown[] {
    valid(Array.isArray(value));
    return value;
}
function jiraId(value: unknown) {
    valid((typeof value === 'string' || Number.isSafeInteger(value)) && idPattern.test(String(value)));
    return String(value);
}
function time(value: unknown) {
    if (typeof value === 'number') {
        valid(Number.isSafeInteger(value) && (value >= 1e9 && value < 1e10 || value >= 1e12 && value < 1e13));
        return value < 1e10 ? value * 1000 : value;
    }
    valid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(value)
        && calendarDate(value.slice(0, 10)) && Number.isSafeInteger(Date.parse(value)));
    return Date.parse(value);
}

function offsetPage<T>(value: unknown, requested: JiraOffset, parse: (item: unknown) => T): JiraOffsetPage<T> {
    const { startAt, maxResults, isLast, total, values } = object(value);
    valid(startAt === requested.startAt && typeof maxResults === 'number' && Number.isSafeInteger(maxResults) && maxResults > 0);
    valid(isLast === undefined || typeof isLast === 'boolean');
    valid(total === undefined || typeof total === 'number' && Number.isSafeInteger(total) && total >= 0);
    valid(isLast !== undefined || total !== undefined);
    const items = list(values);
    valid(items.length <= maxResults);
    return { startAt, maxResults, ...(isLast !== undefined && { isLast }), ...(total !== undefined && { total }), values: items.map(parse) };
}

function projections(redact: (text: string) => string) {
    function label(value: unknown, max = 255) {
        valid(typeof value === 'string');
        return redact(value).slice(0, max);
    }
    function named(value: unknown): JiraNamedValue {
        const row = object(value);
        return { id: jiraId(row.id), name: row.name == null ? '' : label(row.name) };
    }
    function type(value: unknown): JiraIssueType {
        const { subtask, hierarchyLevel } = object(value);
        valid(subtask === undefined || typeof subtask === 'boolean');
        valid(hierarchyLevel === undefined || typeof hierarchyLevel === 'number' && Number.isSafeInteger(hierarchyLevel));
        return { ...named(value), ...(subtask !== undefined && { subtask }), ...(hierarchyLevel !== undefined && { hierarchyLevel }) };
    }
    function priority(value: unknown): JiraPriority {
        const { statusColor } = object(value);
        return { ...named(value), ...(typeof statusColor === 'string' && /^#[\da-f]{6}$/i.test(statusColor) && { statusColor }) };
    }
    function status(value: unknown): JiraStatus {
        const category = object(value).statusCategory;
        if (category === undefined) return named(value);
        return { ...named(value), category: { ...named(category), key: label(object(category).key) } };
    }
    function issue(value: unknown, projectId: string): JiraProjectIssue {
        const { id, key, fields } = object(value);
        const issueId = jiraId(id);
        const f = object(fields);
        if (jiraId(object(f.project).id) !== projectId) throw new JiraReadError('wrong-project');
        valid(typeof key === 'string' && /^[A-Z][A-Z0-9_]{0,127}-[1-9]\d{0,31}$/.test(key) && redact(key) === key);
        const createdMs = time(f.created), updatedMs = time(f.updated);
        valid(createdMs <= updatedMs);
        return {
            id: issueId, key, projectId, summary: label(f.summary, 1000), createdMs, updatedMs,
            type: type(f.issuetype), status: status(f.status),
            ...('priority' in f && { priority: f.priority === null ? null : priority(f.priority) }),
            ...('resolution' in f && { resolution: f.resolution === null ? null : named(f.resolution) }),
        };
    }
    function history(value: unknown) {
        const row = object(value);
        const historyId = jiraId(row.id), atMs = time(row.created);
        const events = list(row.items).flatMap<JiraStatusChange>((raw, itemIndex) => {
            const item = object(raw);
            valid(typeof item.fieldId === 'string' || typeof item.field === 'string');
            const systemStatus = item.fieldId === 'status' && (item.fieldtype === undefined || item.fieldtype === 'jira');
            const legacyStatus = item.fieldId == null && item.fieldtype === 'jira' && item.field === 'status';
            if (!systemStatus && !legacyStatus) return [];
            return [{
                historyId, atMs, itemIndex,
                fromId: item.from == null ? null : jiraId(item.from), toId: item.to == null ? null : jiraId(item.to),
                ...(item.fromString != null && { fromLabel: label(item.fromString) }),
                ...(item.toString != null && { toLabel: label(item.toString) }),
            }];
        });
        return { historyId, events };
    }
    function nextToken(value: unknown) {
        if (value == null) return {};
        valid(isToken(value) && redact(value) === value);
        return { nextPageToken: value };
    }
    return { named, type, priority, status, issue, history, nextToken };
}

function createSession(transport: typeof fetch, connection: JiraCloudConnection, destination: { id?: string; key: string },
    assertCurrent: () => void): JiraProjectSession {
    const redact = textFilter(connection);
    let pinnedId = destination.id;
    let verified = false;
    const parse = projections(redact);
    // Jira history omits project.id. Only grant access after validating a complete issue
    // response, and never let an older response undo a more recent membership check.
    let sequence = 0, projectCheck = 0;
    const membership = new Map<string, { order: number; verified: boolean }>();

    function reserve(issueIds: string[], order: number) {
        if (order < projectCheck || issueIds.some(id => (membership.get(id)?.order ?? 0) > order))
            throw new JiraReadError('unverified-issue');
        for (const id of issueIds) membership.set(id, { order, verified: false });
    }
    function checkedIssues(rows: unknown[], id: string, order: number, unresolved?: JiraIssueBatch['unresolved']) {
        reserve(rows.map(row => jiraId(object(row).id)), order);
        const issues: JiraProjectIssue[] = [];
        const moved: string[] = [];
        let invalid = false;
        for (const row of rows) {
            try { issues.push(parse.issue(row, id)); }
            catch (error) {
                if (error instanceof JiraReadError && error.code === 'wrong-project') moved.push(jiraId(object(row).id));
                else invalid = true;
            }
        }
        // Even a malformed sibling must not erase a confirmed revocation.
        if (moved.length && (!unresolved || invalid)) throw new JiraReadError('wrong-project', undefined, undefined, moved);
        if (invalid) throw new JiraReadError('invalid-response');
        for (const id of moved) unresolved!.push({ id, reason: 'moved' });
        for (const issue of issues) membership.set(issue.id, { order, verified: true });
        return issues;
    }

    function projectId() {
        if (!verified || !pinnedId) throw new JiraReadError('project-unverified');
        return pinnedId;
    }
    function checkMembership(requested: string[]) {
        projectId();
        if (requested.some(id => !membership.get(id)?.verified)) throw new JiraReadError('unverified-issue');
    }
    async function read(op: Parameters<typeof requestJiraRead>[2], signal: AbortSignal) {
        input(signal instanceof AbortSignal);
        assertCurrent();
        const result = await requestJiraRead(transport, connection, op, signal);
        assertCurrent();
        if (signal.aborted) throw new JiraReadError('aborted');
        if (result.code === 'http') throw new JiraReadError('http', result.status, result.retryAfterMs);
        if (result.code) throw new JiraReadError(result.code);
        return result.data;
    }
    return {
        assertCurrent,
        async project(signal) {
            verified = false;
            projectCheck = ++sequence;
            membership.clear();
            const row = object(await read({ kind: 'project', id: pinnedId ?? destination.key }, signal));
            const project = parse.named(row);
            valid(typeof row.key === 'string' && keyPattern.test(row.key) && redact(row.key) === row.key);
            if (pinnedId && project.id !== pinnedId) throw new JiraReadError('wrong-project');
            pinnedId = project.id;
            verified = true;
            return { ...project, key: row.key };
        },
        async types(signal, level) {
            input(level === undefined || level === 1);
            const id = projectId();
            const rows = list(await read({ kind: 'types', id, level }, signal));
            const seen = new Set<string>();
            return rows.map(row => {
                const type = parse.type(row);
                const scope = object(row).scope;
                if (scope != null && object(scope).type === 'PROJECT')
                    valid(jiraId(object(object(scope).project).id) === id);
                valid(!seen.has(type.id) && (level === undefined || type.subtask !== true &&
                    (type.hierarchyLevel === undefined || type.hierarchyLevel === level)));
                seen.add(type.id);
                return type;
            });
        },
        async statuses(signal) {
            return list(await read({ kind: 'statuses', id: projectId() }, signal)).map(row => ({
                ...parse.type(row), statuses: list(object(row).statuses).map(parse.status),
            }));
        },
        async prioritiesPage(query, signal) {
            only(query, ['startAt','maxResults']);
            const page = offset(query);
            return offsetPage(await read({ kind: 'priorities', id: projectId(), page }, signal), page, parse.priority);
        },
        async resolutionsPage(query, signal) {
            projectId();
            only(query, ['startAt','maxResults']);
            const page = offset(query);
            return offsetPage(await read({ kind: 'resolutions', page }, signal), page, parse.named);
        },
        async searchPage(query, signal) {
            const id = projectId();
            const order = ++sequence;
            const result = object(await read({ kind: 'search', id, search: searchParams(query) }, signal));
            const next = parse.nextToken(result.nextPageToken);
            valid(typeof result.isLast === 'boolean' && result.isLast === !next.nextPageToken);
            const warningCount = [result.warnings, result.warningMessages].reduce<number>(
                (sum, warnings) => sum + (warnings === undefined ? 0 : list(warnings).length), 0);
            const issues = checkedIssues(list(result.issues), id, order);
            return { issues, isLast: result.isLast, ...next, warningCount };
        },
        async issuesBatch(issueIds, signal, mode) {
            input(mode === undefined || mode === 'access' || mode === 'individual');
            const id = projectId();
            const requested = ids(issueIds, mode === 'individual' ? 1 : 100);
            const order = ++sequence;
            reserve(requested, order);
            let result: Record<string, unknown>;
            if (mode === 'individual') {
                const [issueId] = requested;
                try {
                    result = { issues: [await read({ kind: 'issue', id: issueId }, signal)] };
                } catch (error) {
                    if (error instanceof JiraReadError && (error.status === 403 || error.status === 404))
                        return { issues: [], issueErrors: [], unresolved: [{ id: issueId, reason: 'unavailable' }] };
                    throw error;
                }
            } else result = object(await read({ kind: 'issues', ids: requested }, signal));
            const rows = list(result.issues);
            const issueErrors = result.issueErrors === undefined ? [] : list(result.issueErrors).map(value => jiraId(object(value).id));
            const remaining = new Set(requested);
            for (const key of [...issueErrors, ...rows.map(row => jiraId(object(row).id))]) valid(remaining.delete(key));
            if (!mode) return { issues: checkedIssues(rows, id, order), issueErrors };
            const unresolved: NonNullable<JiraIssueBatch['unresolved']> = [];
            const issues = checkedIssues(rows, id, order, unresolved);
            // Jira does not identify deleted or invisible issues in issueErrors.
            for (const id of issueErrors) unresolved.push({ id, reason: 'issue-error' });
            for (const id of remaining) unresolved.push({ id, reason: 'missing' });
            return { issues, issueErrors, unresolved };
        },
        async statusChangesPage(query, signal) {
            only(query, ['issueIds','nextPageToken','maxResults']);
            const requested = ids(query.issueIds, 1000);
            checkMembership(requested);
            const result = object(await read({ kind: 'changes', ids: requested, page: cursor(query, 10000) }, signal));
            checkMembership(requested);
            const issueChangeLogs = list(result.issueChangeLogs).map(value => {
                const group = object(value);
                const issueId = jiraId(group.issueId);
                valid(requested.includes(issueId));
                return { issueId, events: list(group.changeHistories).flatMap(row => parse.history(row).events) };
            });
            const next = parse.nextToken(result.nextPageToken);
            valid(result.isLast === undefined || result.isLast === !next.nextPageToken);
            return { issueChangeLogs, ...next };
        },
        async issueChangesPage(query, signal) {
            only(query, ['issueId','startAt','maxResults']);
            const [id] = ids([query.issueId]);
            checkMembership([id]);
            const page = offset(query);
            const result = await read({ kind: 'history', id, page }, signal);
            checkMembership([id]);
            const { values, ...bounds } = offsetPage(result, page, parse.history);
            return { ...bounds, historyIds: values.map(row => row.historyId), values: values.map(row => row.events) };
        },
    };
}
