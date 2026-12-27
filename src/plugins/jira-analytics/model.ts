import type { JiraIssueType, JiraProjectIssue, JiraStatusChange } from '../../plugin-sdk';

export type JiraId = string;
export const MAX_COMPLETION_STATUSES = 1000;

export interface IssueSnapshot {
    issue: JiraProjectIssue;
    asOfMs: number;
}

export interface StatusHistoryInput {
    events: readonly JiraStatusChange[];
    /** All pages refer to the verified issue version. An empty complete history is valid. */
    complete: boolean;
}

export type StatusTransition = JiraStatusChange & { toId: JiraId };

export interface TimeRange {
    startMs: number;
    endMs: number;
}

export interface StatusInterval extends TimeRange {
    statusId: JiraId;
    current: boolean;
}

export interface StatusTime {
    statusId: JiraId;
    durationMs: number;
}

export interface ScatterplotPoint {
    issueId: JiraId;
    typeId: JiraId;
    priorityId?: JiraId | null;
    resolutionId?: JiraId | null;
    completionMs: number;
    cycleMs: number;
    cycleDays: number;
}

export interface CycleTimeSelection {
    completionIds: readonly JiraId[];
    cycleIds: readonly JiraId[];
}

export type CycleTimeExclusion =
    | 'incomplete-issue-history' | 'subtask' | 'unverified-issue-type'
    | 'not-completed' | 'no-completion-transition' | 'no-time-in-selected-statuses';

export type IssueTypeKind = 'subtask' | 'epic' | 'standard' | 'epic-unknown' | 'subtask-unknown';

export function classifyIssueType(type: JiraIssueType, catalogType?: JiraIssueType): IssueTypeKind {
    const known = catalogType?.id === type.id ? catalogType : undefined;
    if ([type, known].some(value => value && (value.subtask === true ||
        (value.hierarchyLevel !== undefined && value.hierarchyLevel < 0)))) return 'subtask';
    const level = type.hierarchyLevel ?? known?.hierarchyLevel;
    if (level === 1) return 'epic';
    if (level !== undefined) return 'standard';
    return (type.subtask ?? known?.subtask) === false ? 'epic-unknown' : 'subtask-unknown';
}

export function isJiraId(value: unknown): value is JiraId {
    return typeof value === 'string' && /^\d{1,32}$/.test(value);
}

export function isTimestamp(value: number): boolean {
    return Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000;
}

export type PeriodSelection =
    | { preset: 'last-30-days' | 'last-3-months' | 'last-6-months' | 'last-12-months' }
    | { preset: 'custom'; startDate: string; endDate: string };

export type PercentileRank = 30 | 50 | 70 | 85 | 95 | 98;

export type OptionSelection<T> =
    | { mode: 'defaults'; include?: readonly T[]; exclude?: readonly T[] }
    | { mode: 'explicit'; ids: readonly T[] };

export interface AnalyticsPreferences {
    period?: PeriodSelection;
    completionIds?: readonly JiraId[];
    cycleIds?: readonly JiraId[];
    types?: OptionSelection<JiraId>;
    priorities?: OptionSelection<JiraId | null>;
    excludedResolutionIds?: readonly (JiraId | null)[];
    visiblePercentiles?: readonly PercentileRank[];
}

export interface SampleFilters {
    typeIds: readonly JiraId[];
    priorityIds: readonly (JiraId | null)[];
    includeUnknownPriority: boolean;
    excludedResolutionIds: readonly (JiraId | null)[];
}

export interface ResolvedSettings extends CycleTimeSelection {
    period: PeriodSelection;
    filters: SampleFilters;
    visiblePercentiles: readonly PercentileRank[];
    completionSource: 'saved' | 'verified-order' | 'category' | 'manual';
    overlappingStatusIds: readonly JiraId[];
}
