import { manifest } from './manifest';
import { scenarioStorageKey } from './scenario';
import { isIssueKey, jiraIssueKeysScenario } from './scenarios/jira-issue-keys';

/** Reads the keys from the last successful analysis, even after a failed rerun. */
export function createAiScreenIssueKeysV1(storage: { read(parts: string[]): unknown }) {
    return {
        version: 1 as const,
        read(meetingId: string): readonly string[] {
            const key = scenarioStorageKey(jiraIssueKeysScenario, meetingId);
            const report = storage.read(['plugins', manifest.id, key + '.json']) as
                { result?: { detections?: unknown } } | undefined;
            const detections = report?.result?.detections;
            if (!Array.isArray(detections)) return [];
            return Object.freeze([...new Set(detections.map(item => item?.issueKey).filter(isIssueKey))]);
        },
    };
}
