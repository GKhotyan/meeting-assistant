import { createHash } from 'node:crypto';
import type { PluginContext } from '../../../../plugin-sdk';

export const jiraTimelineReportKey = (meetingId: string) =>
    'jira-' + createHash('sha256').update(meetingId).digest('hex');

interface JiraTimelineReport {
    issueKeys: string[];
    intervals: {
        issueKey: string;
        startMs: number;
        endMs: number;
        endEstimated: boolean;
        audio?: unknown;
    }[];
    firstCaptureMs: number;
    timingNote: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isTimestamp = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isIssueKey = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= 128 && /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(value);

export function isJiraTimelineReport(value: unknown): value is JiraTimelineReport {
    if (!isRecord(value)) return false;
    const { issueKeys, intervals, firstCaptureMs, timingNote } = value;
    return Array.isArray(issueKeys) && issueKeys.every(isIssueKey) &&
        isTimestamp(firstCaptureMs) && typeof timingNote === 'string' &&
        Array.isArray(intervals) && intervals.every(interval =>
            isRecord(interval) && isIssueKey(interval.issueKey) &&
            isTimestamp(interval.startMs) && isTimestamp(interval.endMs) &&
            interval.startMs >= firstCaptureMs && interval.endMs >= interval.startMs &&
            typeof interval.endEstimated === 'boolean');
}

/** Read the persisted report without probing, starting or requiring an OCR engine. */
export function readJiraTimelineKeys(storage: Pick<PluginContext['storage'], 'read'>, meetingId: string): readonly string[] {
    const report = storage.read(jiraTimelineReportKey(meetingId)) as { issueKeys?: unknown } | undefined;
    if (!Array.isArray(report?.issueKeys)) return [];
    return Object.freeze([...new Set(report.issueKeys.filter(isIssueKey))]);
}

export function audioOffsets(audio: unknown) {
    if (!isRecord(audio) || !isTimestamp(audio.startMs)) return {};
    return {
        audioStartOffsetMs: audio.startMs,
        ...(isTimestamp(audio.endMs) ? { audioEndOffsetMs: audio.endMs } : {}),
    };
}
