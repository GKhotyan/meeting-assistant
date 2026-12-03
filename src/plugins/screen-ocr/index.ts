import { manifest } from './manifest';
import { readJiraTimelineKeys } from './scenarios/jira-issue-timeline/report';

export interface ScreenOcrIssueKeysV1 {
    readonly version: 1;
    /** Reads the last saved keys, even when Screen OCR or its engine is unavailable. */
    read(meetingId: string): readonly string[];
}

export function createScreenOcrIssueKeysV1(storage: { read(parts: string[]): unknown }): ScreenOcrIssueKeysV1 {
    const reports = { read: (key: string) => storage.read(['plugins', manifest.id, key + '.json']) };
    return {
        version: 1,
        read: meetingId => readJiraTimelineKeys(reports, meetingId),
    };
}
