import { setImmediate } from 'node:timers/promises';
import { JiraReadError, type JiraIssueType, type JiraOffset, type JiraOffsetPage, type JiraProjectIssue,
    type JiraProjectSession, type JiraSearch, type JiraStatusChange } from '../../plugin-sdk';
import { buildCatalog, type CatalogInput } from './catalog';
import { reconstructHistory } from './history';
import { classifyIssueType, type TimeRange } from './model';
import type { SavedPreferences, Snapshot, StoredCatalog, StoredIssue } from './storage';

export interface Counters {
    phase: 'Loading project settings' | 'Finding issues' | 'Loading status history' | 'Checking access' | 'Saving results';
    found: number;
    processed: number;
    excluded: number;
    total?: number;
}
export interface Run {
    session: JiraProjectSession;
    signal: AbortSignal;
    progress: Counters;
    now(): number;
    check(): void;
    read<T>(request: () => Promise<T>): Promise<T>;
    restrict(ids: string[] | 'project'): void;
}

function incomplete(): never { throw new JiraReadError('invalid-response'); }
function unavailable(error: unknown) {
    return error instanceof JiraReadError && (error.status === 403 || error.status === 404);
}
function unsupported(error: unknown) {
    return unavailable(error) || error instanceof JiraReadError && (error.status === 400 || error.status === 405);
}
function tooLarge(error: unknown) {
    return error instanceof JiraReadError && (error.code === 'response-too-large' || error.status === 413);
}

async function offsets<T>(run: Run, get: (page: JiraOffset) => Promise<JiraOffsetPage<T>>) {
    const values: T[] = [];
    let total: number | undefined;
    let maxResults = 100;
    for (;;) {
        const startAt = values.length;
        let page;
        try { page = await run.read(() => get({ startAt, maxResults })); }
        catch (error) {
            if (!tooLarge(error) || maxResults === 1) throw error;
            maxResults = Math.ceil(maxResults / 2);
            continue;
        }
        if (page.startAt !== startAt || (total !== undefined && page.total !== undefined && page.total !== total)) incomplete();
        total ??= page.total;
        values.push(...page.values);
        if (total !== undefined && (values.length > total ||
            (page.isLast !== undefined && page.isLast !== (values.length === total)))) incomplete();
        if (page.isLast || values.length === total) return values;
        if (!page.values.length) incomplete();
    }
}

export async function verifyProject(run: Run) {
    try { return await run.read(() => run.session.project(run.signal)); }
    catch (error) {
        if (unavailable(error) || error instanceof JiraReadError && error.code === 'wrong-project') run.restrict('project');
        throw error;
    }
}

export async function directories(run: Run, discover: boolean): Promise<CatalogInput> {
    const { session, signal } = run;
    let partial = false;
    async function optional<T>(get: () => Promise<T[]>): Promise<T[]> {
        try { return await get(); }
        catch (error) {
            if (!unsupported(error) && !tooLarge(error) &&
                !(error instanceof JiraReadError && error.code === 'invalid-response')) throw error;
            partial = true;
            return [];
        }
    }
    const types = await optional(() => run.read(() => session.types(signal)));
    const workflowStatuses = await optional(() => run.read(() => session.statuses(signal)));
    if (!types.length || !workflowStatuses.some(g => g.statuses.length)) partial = true;
    const projectTypes = [...types, ...workflowStatuses];
    let nonEpicTypeIds: Set<string> | undefined;
    if (projectTypes.some(t => t.hierarchyLevel === undefined &&
        !types.some(other => other.id === t.id && other.hierarchyLevel !== undefined))) {
        // Keep a successful empty response distinct from an unavailable directory.
        const [epics] = await optional(async () => [await run.read(() => session.types(signal, 1))]);
        if (epics) {
            const ids = new Set(epics.map(type => type.id));
            const typeIds = new Set(types.map(type => type.id));
            const consistent = projectTypes.every(type => {
                if (type.subtask === true && ids.has(type.id)) return false;
                return type.hierarchyLevel === undefined || (type.hierarchyLevel === 1) === ids.has(type.id);
            });
            if (consistent) {
                if (epics.every(type => typeIds.has(type.id))) {
                    nonEpicTypeIds = new Set(types.filter(type => !ids.has(type.id)).map(type => type.id));
                }
                for (const type of epics) types.push({ ...type, hierarchyLevel: 1 });
            } else partial = true;
        }
    }
    const priorities = await optional(() => offsets(run, page => session.prioritiesPage(page, signal)));
    const resolutions = await optional(() => offsets(run, page => session.resolutionsPage(page, signal)));
    let issues: JiraProjectIssue[] | undefined;
    if (discover && !workflowStatuses.some(g => g.statuses.length)) {
        // One bounded sample, only to suggest observed options. It never supplies coverage.
        issues = await optional(async () => (await run.read(() => session.searchPage({
            mode: 'updated', start: '1970-01-01', maxResults: 100,
        }, signal))).issues);
    }
    return { types, workflowStatuses, priorities, resolutions, issues, partial, nonEpicTypeIds };
}

export function catalog(input: CatalogInput, preferences?: SavedPreferences): StoredCatalog {
    const partial = input.partial || [input.types, input.priorities, input.resolutions].some(list => list?.some(v => !v.name)) ||
        input.workflowStatuses?.some(group => !group.name || group.statuses.some(status => !status.name)) ||
        input.issues?.some(issue => [issue.type, issue.status, issue.priority, issue.resolution].some(v => v && !v.name));
    const result = buildCatalog({ ...input, partial }, preferences, preferences?.priorityColors);
    return { ...result, statusIdsByType: Object.fromEntries(result.statusIdsByType) };
}

function advance(seen: Set<string>, token?: string) {
    if (token && seen.has(token)) incomplete();
    if (token) seen.add(token);
    return token;
}

async function search(run: Run, range: TimeRange, statusIds: readonly string[]) {
    const date = (ms: number, days: number) => new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
    const start = date(range.startMs, -2);
    const queries: JiraSearch[] = [
        { mode: 'changed', start, end: date(range.endMs, 2), statusIds, maxResults: 100 },
        { mode: 'updated', start, statusIds, maxResults: 100 },
        { mode: 'updated', start, maxResults: 100 },
    ];
    // A changed predicate or an unsupported historical ID can require a wider search.
    // Always restart the cursor, retaining known IDs for direct reconciliation.
    const found = new Map<string, JiraProjectIssue>();
    for (const query of queries) {
        const seen = new Set<string>();
        let token: string | undefined;
        for (;;) {
            let page;
            try { page = await run.read(() => run.session.searchPage({ ...query, nextPageToken: token }, run.signal)); }
            catch (error) {
                if (tooLarge(error) && query.maxResults > 1) {
                    query.maxResults = Math.ceil(query.maxResults / 2);
                    token = undefined;
                    seen.clear();
                    continue;
                }
                if (error instanceof JiraReadError && error.status === 400 && !token && query.statusIds) break;
                throw error;
            }
            for (const issue of page.issues) {
                const earlier = found.get(issue.id);
                if (!earlier || earlier.updatedMs <= issue.updatedMs) found.set(issue.id, issue);
            }
            run.progress.found = found.size;
            if (page.warningCount && query.statusIds) break;
            if (page.warningCount || page.isLast !== !page.nextPageToken) incomplete();
            token = advance(seen, page.nextPageToken);
            if (!token) return found;
            // Buffered responses can resolve in one turn across the entire search.
            await setImmediate(undefined, { signal: run.signal });
        }
    }
    return incomplete();
}

async function split<T>(ids: string[], operation: (ids: string[]) => Promise<Map<string, T>>): Promise<Map<string, T>> {
    try { return await operation(ids); }
    catch (error) {
        if (!tooLarge(error) || ids.length < 2) throw error;
        const middle = Math.ceil(ids.length / 2);
        const first = await split(ids.slice(0, middle), operation);
        for (const [id, item] of await split(ids.slice(middle), operation)) first.set(id, item);
        return first;
    }
}

async function access(run: Run, ids: string[], restored: Set<string>) {
    run.progress.phase = 'Checking access';
    return split(ids, async batch => {
        const { session, signal } = run;
        const response = await run.read(() => session.issuesBatch(batch, signal, 'access'));
        const confirmed = new Map(response.issues.map(issue => [issue.id, issue]));
        const unresolved = response.unresolved ?? [];
        const denied = unresolved.filter(row => row.reason === 'moved' || row.reason === 'unavailable').map(row => row.id);
        if (denied.length) run.restrict(denied);
        const absent = new Set(denied);
        for (const id of batch) {
            if (confirmed.has(id) || absent.has(id)) continue;
            // A missing ID requires a direct check. Transport failures leave prior evidence unchanged.
            try {
                const direct = await run.read(() => session.issuesBatch([id], signal, 'individual'));
                const issue = direct.issues[0];
                if (issue?.id === id) confirmed.set(id, issue);
                else if (direct.unresolved?.some(r => r.id === id && (r.reason === 'moved' || r.reason === 'unavailable')))
                    run.restrict([id]);
                else incomplete();
            } catch (error) {
                if (error instanceof JiraReadError && error.code === 'invalid-response' && !response.issueErrors.includes(id))
                    run.restrict([id]);
                throw error;
            }
        }
        for (const id of batch) {
            if (confirmed.has(id)) restored.add(id);
            else restored.delete(id);
        }
        return confirmed;
    });
}

async function bulk(run: Run, ids: string[]) {
    return split(ids, async issueIds => {
        const histories = new Map<string, JiraStatusChange[]>();
        const seen = new Set<string>();
        let token: string | undefined;
        do {
            let page;
            try {
                page = await run.read(() => run.session.statusChangesPage({
                    issueIds, maxResults: 1000, nextPageToken: token,
                }, run.signal));
            } catch (error) {
                if (unsupported(error) || (tooLarge(error) && issueIds.length === 1)) return new Map<string, JiraStatusChange[]>();
                throw error;
            }
            for (const { issueId, events } of page.issueChangeLogs) {
                const list = histories.get(issueId) ?? [];
                for (const event of events) list.push(event);
                histories.set(issueId, list);
            }
            token = advance(seen, page.nextPageToken);
        } while (token);
        return histories;
    });
}

async function single(run: Run, issueId: string) {
    try {
        const read = () => {
            const seen = new Set<string>();
            return offsets(run, async page => {
                const result = await run.session.issueChangesPage({ ...page, issueId }, run.signal);
                if (result.historyIds.length !== result.values.length) incomplete();
                for (const id of result.historyIds) {
                    if (seen.has(id)) incomplete();
                    seen.add(id);
                }
                return result;
            });
        };
        let rows;
        try { rows = await read(); }
        catch (error) {
            if (!(error instanceof JiraReadError) || error.code !== 'invalid-response') throw error;
            rows = await read();
        }
        return rows.flat();
    } catch (error) {
        if (!unavailable(error)) throw error;
        run.restrict([issueId]);
        return undefined;
    }
}

function normalized(issue: JiraProjectIssue, history: ReturnType<typeof reconstructHistory>): StoredIssue {
    if (history.state !== 'complete') return incomplete();
    return {
        issueId: issue.id, key: issue.key, projectId: issue.projectId, summary: issue.summary,
        typeId: issue.type.id, currentStatusId: issue.status.id, createdMs: issue.createdMs, updatedMs: issue.updatedMs,
        ...(issue.priority !== undefined && { priorityId: issue.priority?.id ?? null }),
        ...(issue.resolution !== undefined && { resolutionId: issue.resolution?.id ?? null }),
        initialStatusId: history.initialStatusId, events: history.transitions,
    };
}

export async function synchronize(run: Run, input: CatalogInput, preferences: SavedPreferences, range: TimeRange,
    previous: Set<string>, checkedAtMs: number) {
    try { return await collect(run, input, preferences, range, previous, checkedAtMs); }
    catch (error) {
        // A batch or search endpoint denial alone is not proof of project-wide revocation.
        if (unavailable(error)) await verifyProject(run);
        throw error;
    }
}

async function collect(run: Run, input: CatalogInput, preferences: SavedPreferences, range: TimeRange,
    previous: Set<string>, checkedAtMs: number) {
    const statusIds = preferences.completionIds!;
    const completion = new Set(statusIds);
    const known = new Map<string, JiraIssueType>();
    for (const type of [...input.types ?? [], ...input.workflowStatuses ?? []]) {
        const old = known.get(type.id);
        if (!old || classifyIssueType(type) === 'subtask' ||
            (classifyIssueType(old) !== 'subtask' && old.hierarchyLevel === undefined)) known.set(type.id, type);
    }
    function candidate(issue: JiraProjectIssue) {
        const kind = classifyIssueType(issue.type, known.get(issue.type.id));
        return completion.has(issue.status.id) && kind !== 'subtask' && kind !== 'subtask-unknown';
    }
    const { progress } = run;
    progress.phase = 'Finding issues';
    const found = await search(run, range, statusIds);
    const restored = new Set<string>();
    const issues: StoredIssue[] = [];
    const observed: JiraProjectIssue[] = [];
    const excluded: Snapshot['coverage']['excluded'] = {};
    function exclude(reason: keyof typeof excluded) {
        excluded[reason] = (excluded[reason] ?? 0) + 1;
        progress.excluded++;
        progress.processed++;
    }

    // Reconcile omissions by stable ID. A direct, still-eligible hit takes the full history path.
    const missing = [...previous].filter(id => !found.has(id));
    for (let i = 0; i < missing.length; i += 100) {
        const checked = await access(run, missing.slice(i, i + 100), restored);
        for (const [id, issue] of checked) {
            if (candidate(issue) && issue.updatedMs >= range.startMs && issue.createdMs < range.endMs) found.set(id, issue);
        }
    }
    const ids = [...found.keys()];
    progress.total = progress.found = ids.length;
    for (let i = 0; i < ids.length; i += 100) {
        let pending = ids.slice(i, i + 100).map(id => found.get(id)!);
        for (let pass = 0; pending.length; pass++) {
            if (pass > 2) incomplete();
            run.check();
            progress.phase = 'Loading status history';
            const selected = pending.filter(candidate);
            const histories = selected.length ? await bulk(run, selected.map(issue => issue.id)) : new Map<string, JiraStatusChange[]>();
            const results = new Map<string, ReturnType<typeof reconstructHistory>>();
            for (const issue of selected) {
                const restore = (events: JiraStatusChange[]) =>
                    reconstructHistory({ issue, asOfMs: run.now() }, { events, complete: true });
                const events = histories.get(issue.id);
                let result = events && restore(events);
                if (!result || result.state === 'incomplete') {
                    const replacement = await single(run, issue.id);
                    if (!replacement) continue;
                    result = restore(replacement);
                }
                results.set(issue.id, result);
                histories.delete(issue.id);
            }
            const checked = await access(run, pending.map(issue => issue.id), restored);
            const changed: JiraProjectIssue[] = [];
            for (const issue of pending) {
                const current = checked.get(issue.id);
                if (current && (current.updatedMs < issue.updatedMs || current.createdMs !== issue.createdMs)) incomplete();
                if (!current || !candidate(current)) {
                    exclude(current && classifyIssueType(current.type, known.get(current.type.id)) === 'subtask-unknown'
                        ? 'unverified-issue-type' : 'departed');
                    continue;
                }
                if (JSON.stringify(current) !== JSON.stringify(issue)) {
                    changed.push(current);
                    continue;
                }
                const result = results.get(issue.id);
                if (!result || result.state === 'incomplete' && result.reason === 'invalid-snapshot') incomplete();
                if (result.state === 'incomplete') exclude('incomplete-issue-history');
                else {
                    issues.push(normalized(current, result));
                    observed.push(current);
                    progress.processed++;
                }
            }
            pending = changed;
            await setImmediate(undefined, { signal: run.signal });
        }
    }
    run.check();
    if (progress.processed !== ids.length) incomplete();
    const fetchedAtMs = run.now();
    const coverage: Snapshot['coverage'] = { ...range, statusIds, checkedAtMs, fetchedAtMs, queryVersion: 'v1',
        complete: true, candidates: ids.length, excluded };
    function* events() {
        for (const issue of issues) yield* issue.events;
    }
    const merged = catalog({ ...input, issues: observed, events: events() }, preferences);
    return { issues, catalog: merged, coverage, restoredIds: [...restored] };
}
