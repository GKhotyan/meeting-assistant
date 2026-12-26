import type { JiraIssueType } from '../../plugin-sdk';
import { classifyIssueType } from './model';
import type { CycleTimeExclusion, CycleTimeSelection, JiraId, ScatterplotPoint, StatusInterval, StatusTime } from './model';
import type { CompleteHistory, ReconstructedHistory } from './history';

const dayMs = 86_400_000;

type MeasuredInterval = StatusInterval & {
    included: boolean;
    reason: 'included' | 'after-completion' | 'completion-status' | 'status-not-selected';
};

export type CycleTimeResult =
    | { state: 'unavailable'; reason: 'no-completion-statuses' | 'no-working-statuses' }
    | { state: 'excluded'; reason: CycleTimeExclusion }
    | {
        state: 'point';
        point: ScatterplotPoint;
        createdMs: number;
        initialStatusId: JiraId;
        firstWorkMs: number;
        reopenCount: number;
        transitions: CompleteHistory['transitions'];
        intervals: readonly MeasuredInterval[];
        byStatus: readonly StatusTime[];
    };

export function calculateCycleTime(
    history: ReconstructedHistory, selection: CycleTimeSelection, catalogType?: JiraIssueType,
): CycleTimeResult {
    const completion = new Set(selection.completionIds);
    if (!completion.size) return { state: 'unavailable', reason: 'no-completion-statuses' };
    const working = new Set(selection.cycleIds.filter(id => !completion.has(id)));
    if (!working.size) return { state: 'unavailable', reason: 'no-working-statuses' };
    if (history.state === 'incomplete') return { state: 'excluded', reason: 'incomplete-issue-history' };

    const { issue } = history.snapshot;
    const type = classifyIssueType(issue.type, catalogType);
    if (type === 'subtask') return { state: 'excluded', reason: 'subtask' };
    if (type === 'subtask-unknown') return { state: 'excluded', reason: 'unverified-issue-type' };
    if (!completion.has(issue.status.id)) return { state: 'excluded', reason: 'not-completed' };

    let finalEntry = -1;
    let reopenCount = 0;
    let intervalIndex = 0;
    for (const { fromId, toId } of history.transitions) {
        // An initial assignment has no preceding visit or completion transition.
        if (fromId === null) continue;
        const fromCompleted = completion.has(fromId);
        const toCompleted = completion.has(toId);
        if (fromCompleted && !toCompleted) reopenCount++;
        if (!fromCompleted && toCompleted) finalEntry = intervalIndex;
        intervalIndex++;
    }
    if (finalEntry === -1) return { state: 'excluded', reason: 'no-completion-transition' };

    const completionMs = history.intervals[finalEntry].endMs;
    const totals = new Map<JiraId, number>();
    let firstWorkMs: number | undefined;
    let cycleMs = 0;
    const intervals = history.intervals.map((interval, index): MeasuredInterval => {
        const included = index <= finalEntry && working.has(interval.statusId);
        if (included) {
            const durationMs = interval.endMs - interval.startMs;
            firstWorkMs ??= interval.startMs;
            totals.set(interval.statusId, (totals.get(interval.statusId) ?? 0) + durationMs);
            cycleMs += durationMs;
        }
        const reason = included ? 'included' : index > finalEntry ? 'after-completion' :
            completion.has(interval.statusId) ? 'completion-status' : 'status-not-selected';
        return { ...interval, included, reason };
    });
    if (firstWorkMs === undefined) return { state: 'excluded', reason: 'no-time-in-selected-statuses' };

    return {
        state: 'point',
        point: {
            issueId: issue.id, typeId: issue.type.id, completionMs, cycleMs, cycleDays: cycleMs / dayMs,
            ...(issue.priority !== undefined && { priorityId: issue.priority?.id ?? null }),
            ...(issue.resolution !== undefined && { resolutionId: issue.resolution?.id ?? null }),
        },
        createdMs: issue.createdMs, initialStatusId: history.initialStatusId, firstWorkMs, reopenCount,
        transitions: history.transitions, intervals,
        byStatus: [...totals].map(([statusId, durationMs]) => ({ statusId, durationMs })),
    };
}

export function formatDuration(ms: number): string {
    if (ms === 0) return '0m';
    if (ms < 60_000) return '<1m';
    const minutes = Math.floor(ms / 60_000);
    const units = [[Math.floor(minutes / 1440), 'd'], [Math.floor(minutes / 60) % 24, 'h'], [minutes % 60, 'm']] as const;
    return units.filter(([value]) => value > 0).map(([value, unit]) => `${value}${unit}`).join(' ');
}
