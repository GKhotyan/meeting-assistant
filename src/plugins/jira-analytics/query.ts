import { AnalyticsError } from '../../plugin-sdk';
import { evaluateCoverage } from './coverage';
import { calculateCycleTime } from './cycle-time';
import { isJiraId, type ScatterplotPoint, type TimeRange } from './model';
import { resolveSettings } from './settings';
import { restore, type AccessState, type SavedPreferences, type Snapshot } from './storage';

export interface Version {
    snapshotRevision: string;
    accessRevision: string;
    preferencesRevision: string | null;
    bindingRevision: string;
    criteria?: string;
}
export interface ReadContext {
    credentialTag: string;
    bindingRevision: string;
    scopeRevision: string;
    state?: AccessState;
    preferences?: SavedPreferences;
    liveRunId?: string;
}
export type Query =
    | { kind: 'state' }
    | { kind: 'permissions'; cursor?: number }
    | { kind: 'recheck'; cursor?: number }
    | { kind: 'catalog'; version: Version; group: 'statuses' | 'types' | 'priorities' | 'resolutions'; cursor?: number }
    | { kind: 'coverage'; range: TimeRange; version: Version }
    | { kind: 'points'; savedCompletion?: boolean; range: TimeRange; version: Version; cursor?: number }
    | { kind: 'issue'; savedCompletion?: boolean; range: TimeRange; version: Version; issueId: string; cursor?: number };

export function page<T>(values: readonly T[], cursor = 0) {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > values.length) throw new AnalyticsError('invalid-query');
    const items: T[] = [];
    let bytes = 0;
    for (let i = cursor; i < values.length && items.length < 500; i++) {
        bytes += Buffer.byteLength(JSON.stringify(values[i])) + 1;
        if (bytes > 128 * 1024) break;
        items.push(values[i]);
    }
    if (!items.length && cursor < values.length) throw new AnalyticsError('too-large');
    const next = cursor + items.length;
    return { items, ...(next < values.length && { nextCursor: next }) };
}

function lastAttempt(ctx: ReadContext, snapshot?: Snapshot) {
    const attempt = ctx.state?.attempt;
    if (attempt?.status !== 'running' || ctx.liveRunId === attempt.runId) return attempt;
    return { ...attempt, status: snapshot?.runId === attempt.runId ? 'succeeded' : 'interrupted' };
}

function coverage(snapshot: Snapshot, range: TimeRange, completionIds: readonly string[]) {
    const c = snapshot.coverage;
    try {
        const result = evaluateCoverage([c], range, completionIds, 'v1', c.checkedAtMs);
        if (!completionIds.length) return result;
        const effectiveRange = { startMs: Math.max(range.startMs, c.startMs),
            endMs: Math.min(range.endMs, c.endMs, c.checkedAtMs) };
        if (effectiveRange.startMs >= effectiveRange.endMs || completionIds.some(id => !c.statusIds.includes(id)))
            return { ...result, complete: false, state: 'additional-data-required' as const };
        if (effectiveRange.startMs !== range.startMs || effectiveRange.endMs !== range.endMs)
            return { ...result, complete: false, state: 'as-of' as const, effectiveRange };
        return result;
    } catch { throw new AnalyticsError('invalid-query'); }
}

function calculate(snapshot: Snapshot, range: TimeRange, ctx: ReadContext, settings: ReturnType<typeof resolveSettings>) {
    const denied = new Set(ctx.state!.denied);
    const types = new Map(snapshot.catalog.types.map(type => [type.id, type]));
    const points: ScatterplotPoint[] = [];
    const excluded: Record<string, number> = { ...snapshot.coverage.excluded };
    const end = range.endMs;
    function measure(issue: Snapshot['issues'][number]) {
        return calculateCycleTime(restore(issue, types.get(issue.typeId)!, snapshot.coverage.fetchedAtMs), settings);
    }
    for (const issue of snapshot.issues) {
        if (denied.has(issue.issueId)) continue;
        const result = measure(issue);
        if (result.state === 'point') {
            if (result.point.completionMs >= range.startMs && result.point.completionMs < end) points.push(result.point);
        } else if (result.state === 'excluded') {
            excluded[result.reason] = (excluded[result.reason] ?? 0) + 1;
        }
    }
    function detail(issueId: string, cursor?: number) {
        if (!isJiraId(issueId) || !points.some(p => p.issueId === issueId)) throw new AnalyticsError('restricted');
        const issue = snapshot.issues.find(i => i.issueId === issueId)!;
        const result = measure(issue);
        if (result.state !== 'point') throw new AnalyticsError('restricted');
        const { transitions, intervals, ...card } = result;
        const changes = page(transitions, Math.min(cursor ?? 0, transitions.length));
        const visits = page(intervals, cursor);
        return { ...card, key: issue.key, summary: issue.summary, type: types.get(issue.typeId),
            priority: snapshot.catalog.priorities.find(p => p.id === issue.priorityId),
            url: snapshot.identity.site + '/browse/' + issue.key,
            intervals: visits, transitions: changes };
    }
    return { points, excluded, detail };
}

/** One worker-local view. Never pass the history or the complete sample back to the host. */
export function localQueries(snapshot?: Snapshot) {
    let view: { key: string; data: ReturnType<typeof calculate> } | undefined;
    return (query: Query, ctx: ReadContext) => {
        const { state, preferences, bindingRevision } = ctx;
        const attempt = lastAttempt(ctx, snapshot);
        // Internal sync operation only. No labels, fields or history leave the worker.
        if (query.kind === 'recheck') {
            if (!state?.checking || state.attempt.status !== 'running' || state.attempt.runId !== ctx.liveRunId ||
                state.scopeRevision !== ctx.scopeRevision) throw new AnalyticsError('restricted');
            const start = query.cursor ?? 0;
            const issues = snapshot?.issues ?? [];
            if (!Number.isSafeInteger(start) || start < 0 || start > issues.length) throw new AnalyticsError('invalid-query');
            const items = issues.slice(start, start + 500).map(issue => issue.issueId);
            const next = start + items.length;
            return { status: 'recheck' as const, items, nextCursor: next < issues.length ? next : undefined,
                priorityColors: start === 0 ? snapshot?.catalog.priorityColors : undefined };
        }
        if (!snapshot) return { status: 'missing' as const, attempt };
        if (!state || state.checking || state.scopeRevision !== ctx.scopeRevision ||
            snapshot.credentialTag !== ctx.credentialTag || snapshot.grant !== state.grant)
            throw new AnalyticsError('access-check-required');
        if (state.restricted) throw new AnalyticsError('restricted');
        const version: Version = { snapshotRevision: snapshot.revision, accessRevision: state.revision,
            preferencesRevision: preferences?.revision ?? null, bindingRevision };
        // Internal local access projection. Apply the snapshot and revocation gates above
        // independently of the dates, status choices and filters used to calculate points.
        if (query.kind === 'permissions') {
            const start = query.cursor ?? 0;
            if (!Number.isSafeInteger(start) || start < 0 || start > snapshot.issues.length)
                throw new AnalyticsError('invalid-query');
            const denied = new Set(state.denied);
            const items = snapshot.issues.slice(start, start + 500).filter(i => !denied.has(i.issueId))
                .map(({ issueId, key, summary }) => ({ issueId, key, summary }));
            return { status: 'permissions' as const, version, checkedMs: snapshot.coverage.checkedAtMs, items,
                nextCursor: start + 500 < snapshot.issues.length ? start + 500 : undefined };
        }
        if (query.kind === 'state') return { status: 'available' as const, version, attempt,
            savedAtMs: snapshot.savedAtMs, coverage: snapshot.coverage, restrictedIssues: state.denied.length };
        if (!query.version || Object.entries(version).some(([k, v]) => query.version[k as keyof Version] !== v))
            throw new AnalyticsError('stale');
        const c = snapshot.catalog;
        if (query.kind === 'catalog') {
            if (!['statuses', 'priorities', 'types', 'resolutions'].includes(query.group)) throw new AnalyticsError('invalid-query');
            return { status: 'catalog' as const, version, partial: c.partial, ...page<{ id: string | null; name: string }>(
                c[query.group], query.cursor) };
        }
        const saved = query.kind !== 'coverage' && query.savedCompletion;
        const settings = resolveSettings({ ...c, statusIdsByType: new Map(Object.entries(c.statusIdsByType)) },
            saved ? { ...preferences, completionIds: snapshot.coverage.statusIds } : preferences);
        const { range } = query;
        const checked = coverage(snapshot, range, settings.completionIds);
        if (query.kind === 'coverage' || checked.state === 'additional-data-required' || checked.state === 'unavailable')
            return { status: 'coverage' as const, version, coverage: checked };
        if (!settings.cycleIds.some(id => !settings.completionIds.includes(id)))
            return { status: 'no-working-statuses' as const, version };
        version.criteria = range.startMs + '/' + range.endMs + (saved ? '/saved' : '');
        if ((query.cursor || query.version.criteria !== undefined) && query.version.criteria !== version.criteria)
            throw new AnalyticsError('stale');
        const key = JSON.stringify(version);
        if (view?.key !== key) view = { key, data: calculate(snapshot, 'effectiveRange' in checked ? checked.effectiveRange : range, ctx, settings) };
        if (query.kind === 'issue') return { status: 'issue' as const, version,
            issue: view.data.detail(query.issueId, query.cursor) };
        // Stage 3 buildSample applies the returned filters and ranks once, after all pages.
        return { status: 'points' as const, version, coverage: checked, excluded: view.data.excluded,
            ...page(view.data.points, query.cursor), ...(query.cursor ? {} : { settings }) };
    };
}
export type QueryResult = ReturnType<ReturnType<typeof localQueries>>;
