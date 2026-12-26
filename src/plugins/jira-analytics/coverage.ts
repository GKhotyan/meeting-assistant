import { isJiraId, isTimestamp } from './model';
import type { JiraId, TimeRange } from './model';

/** Fragments belong to one candidate snapshot and one Jira project/connection. */
export interface CoverageFragment extends TimeRange {
    statusIds: readonly JiraId[];
    checkedAtMs: number;
    queryVersion: string;
    complete: boolean;
}

interface StatusCoverage {
    statusId: JiraId;
    ranges: readonly TimeRange[];
    lastCheckedAtMs?: number;
}

interface CoverageGap extends TimeRange {
    statusId: JiraId;
    reason: 'unverified' | 'partial';
}

export interface PeriodCoverage {
    state: 'complete' | 'as-of' | 'additional-data-required' | 'unavailable';
    complete: boolean;
    byStatus: readonly StatusCoverage[];
    gaps: readonly CoverageGap[];
    uncheckedTail?: TimeRange;
}

function validRange({ startMs, endMs }: TimeRange) {
    return isTimestamp(startMs) && isTimestamp(endMs) && startMs < endMs;
}

function mergeRanges(ranges: readonly TimeRange[]): TimeRange[] {
    const merged: TimeRange[] = [];
    for (const range of [...ranges].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
        const last = merged.at(-1);
        if (last && last.endMs >= range.startMs) last.endMs = Math.max(last.endMs, range.endMs);
        else merged.push({ ...range });
    }
    return merged;
}

function findGaps(range: TimeRange, complete: readonly TimeRange[], partial: readonly TimeRange[], statusId: JiraId) {
    const gaps: CoverageGap[] = [];
    let cursor = range.startMs;
    let partialIndex = 0;
    function appendUntil(endMs: number) {
        while (cursor < endMs) {
            const candidate = partial[partialIndex];
            if (candidate && candidate.endMs <= cursor) {
                partialIndex++;
                continue;
            }
            const inside = !!candidate && candidate.startMs <= cursor;
            const boundary = candidate ? Math.min(endMs, inside ? candidate.endMs : candidate.startMs) : endMs;
            gaps.push({ statusId, startMs: cursor, endMs: boundary, reason: inside ? 'partial' : 'unverified' });
            cursor = boundary;
        }
    }
    for (const covered of complete) {
        appendUntil(covered.startMs);
        cursor = covered.endMs;
    }
    appendUntil(range.endMs);
    return gaps;
}

/** asOfMs is the requested evaluation horizon. The caller can use the snapshot time to show an as-of view. */
export function evaluateCoverage(
    fragments: readonly CoverageFragment[], range: TimeRange, completionIds: readonly JiraId[],
    queryVersion: string, asOfMs: number,
): PeriodCoverage {
    if (!validRange(range) || !isTimestamp(asOfMs) || !completionIds.every(isJiraId)) {
        throw new RangeError('Invalid coverage request');
    }
    if (completionIds.length === 0) return { state: 'unavailable', complete: false, byStatus: [], gaps: [] };

    const endMs = Math.max(range.startMs, Math.min(range.endMs, asOfMs));
    const uncheckedTail = endMs < range.endMs ? { startMs: endMs, endMs: range.endMs } : undefined;
    const coveredByStatus = new Map([...new Set(completionIds)].sort().map(id => [id, {
        verified: [] as TimeRange[], partial: [] as TimeRange[], lastCheckedAtMs: undefined as number | undefined,
    }]));
    for (const fragment of fragments) {
        if (fragment.queryVersion !== queryVersion || !validRange(fragment) || !isTimestamp(fragment.checkedAtMs)) continue;
        const bounded = {
            startMs: Math.max(range.startMs, fragment.startMs),
            endMs: Math.min(endMs, fragment.endMs, fragment.checkedAtMs),
        };
        if (bounded.startMs >= bounded.endMs) continue;
        for (const id of new Set(fragment.statusIds)) {
            const status = coveredByStatus.get(id);
            if (!status) continue;
            status.lastCheckedAtMs = Math.max(status.lastCheckedAtMs ?? fragment.checkedAtMs, fragment.checkedAtMs);
            (fragment.complete ? status.verified : status.partial).push(bounded);
        }
    }

    const byStatus: StatusCoverage[] = [];
    const gaps: CoverageGap[] = [];
    for (const [statusId, status] of coveredByStatus) {
        const ranges = mergeRanges(status.verified);
        byStatus.push({ statusId, ranges, lastCheckedAtMs: status.lastCheckedAtMs });
        gaps.push(...findGaps({ startMs: range.startMs, endMs }, ranges, mergeRanges(status.partial), statusId));
    }
    const state = endMs === range.startMs || gaps.length ? 'additional-data-required' : uncheckedTail ? 'as-of' : 'complete';
    return { state, complete: state === 'complete', byStatus, gaps, ...(uncheckedTail && { uncheckedTail }) };
}
