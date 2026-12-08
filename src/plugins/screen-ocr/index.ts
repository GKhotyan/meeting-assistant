import { manifest } from './manifest';
import { isJiraTimelineReport, jiraTimelineReportKey, readJiraTimelineKeys } from './scenarios/jira-issue-timeline/report';

export interface ScreenOcrIssueKeysV1 {
    readonly version: 1;
    /** Reads the last saved keys, even when Screen OCR or its engine is unavailable. */
    read(meetingId: string): readonly string[];
    /** Distinguishes a completed zero-key run from a missing timeline. */
    hasReport(meetingId: string): boolean;
}

export function createScreenOcrIssueKeysV1(storage: { read(parts: string[]): unknown }): ScreenOcrIssueKeysV1 {
    const reports = { read: (key: string) => storage.read(['plugins', manifest.id, key + '.json']) };
    return {
        version: 1,
        hasReport: meetingId => isJiraTimelineReport(reports.read(jiraTimelineReportKey(meetingId))),
        read: meetingId => readJiraTimelineKeys(reports, meetingId),
    };
}
