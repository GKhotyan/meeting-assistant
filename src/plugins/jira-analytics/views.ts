import { createHmac, randomBytes } from 'node:crypto';
import { AnalyticsError, PluginRouteConflict } from '../../plugin-sdk';
import { isJiraId, type TimeRange } from './model';
import type { AnalyticsJobs } from './jobs';
import type { QueryResult, Version } from './query';
import type { AnalyticsPreferences } from './model';

const secret = randomBytes(32);
export function revision(...parts: unknown[]) {
    return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');
}

export function requireValid(condition: unknown): asserts condition {
    if (!condition) throw new PluginRouteConflict('Invalid Analytics selection. Review your settings.');
}

export function current(condition: unknown): asserts condition {
    if (!condition) throw new AnalyticsError('stale');
}

export type Input = Record<string, unknown>;
export function fields(value: unknown, keys: string[]): asserts value is Input {
    requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).every(key => keys.includes(key)));
}

export function cursor(value: unknown) {
    if (value === undefined) return;
    requireValid(typeof value === 'string' && /^[1-9]\d{0,8}$/.test(value));
    return Number(value);
}

export function timeRange(input: Input) {
    const instant = (value: unknown) => {
        requireValid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
            Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
        return Date.parse(value);
    };
    const startMs = instant(input.start), endMs = instant(input.end);
    requireValid(startMs < endMs);
    return { startMs, endMs };
}

export function criteria(id: string, version: Version, prefs?: AnalyticsPreferences) {
    // Display preferences are applied to the already loaded points in the browser.
    return revision(id, version.bindingRevision, version.accessRevision, version.snapshotRevision,
        prefs?.cycleIds, prefs?.completionIds);
}

// Only the first points request accepts a state revision. Subsequent pages and issue
// reads require the exact, server-signed interval returned with those points.
function viewToken(base: string, range: TimeRange, saved: boolean) {
    const key = [range.startMs, range.endMs, Number(saved)].join('.');
    return key + '.' + revision(base, key);
}

type Available = Extract<QueryResult, { status: 'available' }>;
export function savedCriteria(id: string, result: Available, prefs?: AnalyticsPreferences) {
    return viewToken(criteria(id, result.version, prefs), result.coverage, true);
}

export interface MeetingInsights {
    enabled(): boolean;
    matches(projectId: string, issueIds: readonly string[], criteriaRev: string, signal: AbortSignal): Promise<string[]>;
    read(projectId: string, issueId: string, criteriaRev: string, signal: AbortSignal, cursor?: string): Promise<{
        items: { createdMs: number; kind: string; body: string }[]; nextCursor?: string;
    }>;
}

export async function view(jobs: AnalyticsJobs, id: string, signal: AbortSignal, input: Input,
    path: 'points' | 'issue' | 'meeting-insights', insights?: MeetingInsights) {
    const issue = path !== 'points';
    const scope = jobs.local(id);
    const { state, binding, preferences } = scope.storage.context('start');
    const { snapshotRevision, criteriaRevision, view, issueId } = input;
    requireValid(typeof snapshotRevision === 'string' && typeof criteriaRevision === 'string');
    current(state && !state.checking && !state.restricted);
    const version: Version = { snapshotRevision, bindingRevision: binding.revision, accessRevision: state.revision,
        preferencesRevision: preferences?.revision ?? null };
    const base = criteria(id, version, preferences);
    const history = path === 'meeting-insights';
    const offset = history ? undefined : cursor(input.cursor);
    const [start, end, flag] = criteriaRevision.split('.');
    const range = issue ? { startMs: Number(start), endMs: Number(end) } : timeRange(input);
    const savedCompletion = flag === '1';
    const token = viewToken(base, range, savedCompletion);
    current(criteriaRevision === token || !issue && !offset && criteriaRevision === base);
    version.criteria = range.startMs + '/' + range.endMs + (savedCompletion ? '/saved' : '');
    const common = { range, version, cursor: offset, savedCompletion };
    const response = { snapshotRevision, criteriaRevision: token };
    if (issue) {
        requireValid(isJiraId(issueId) && (history || view === 'detail' || view === 'card' && !offset));
        const insightsRevision = () => revision('meeting-insights', id, issueId, token);
        if (history) current(input.insightsRevision === insightsRevision());
        const result = await scope.query({ kind: 'issue', issueId, ...common }, signal);
        current(result.status === 'issue');
        if (history) {
            requireValid(input.cursor === undefined || typeof input.cursor === 'string' && /^[a-f0-9-]{36}$/.test(input.cursor));
            if (!insights?.enabled()) return { items: [] };
            return insights.read(id, issueId, base, signal, input.cursor);
        }
        const { key, summary, type, priority, point, byStatus, createdMs, firstWorkMs, reopenCount, url, intervals } = result.issue;
        const card = { ...response, issueId, key, summary, type, priority, byStatus, totalMs: point.cycleMs };
        if (view === 'card') return card;
        return { ...card, createdMs, firstWorkMs, completedMs: point.completionMs, reopenCount, url,
            intervals: intervals.items, nextCursor: intervals.nextCursor,
            ...(!offset && insights?.enabled() && { insightsRevision: insightsRevision() }) };
    }
    const result = await scope.query({ kind: 'points', ...common }, signal);
    if (result.status === 'coverage') return { ...response, coverage: result.coverage };
    if (result.status === 'no-working-statuses') return { ...response, status: result.status };
    current(result.status === 'points');
    let issuesWithInsights: string[] | undefined;
    if (insights?.enabled() && result.items.length) {
        const stamp = scope.snapshotStamp?.();
        issuesWithInsights = await insights.matches(id, result.items.map(p => p.issueId), base, signal);
        signal.throwIfAborted();
        const now = scope.storage.context('return');
        current(now.state?.revision === state.revision && !now.state.checking && !now.state.restricted &&
            now.binding.revision === binding.revision && now.preferences?.revision === preferences?.revision &&
            scope.snapshotStamp?.() === stamp);
    }
    return { ...response, coverage: result.coverage, excludedByReason: result.excluded,
        settings: result.settings, nextCursor: result.nextCursor,
        ...(issuesWithInsights?.length && { issuesWithInsights }),
        items: result.items.map(p => [p.issueId, p.completionMs, p.cycleMs, p.typeId,
            p.priorityId === undefined ? 'unknown' : p.priorityId, p.resolutionId === undefined ? 'unknown' : p.resolutionId]) };
}
