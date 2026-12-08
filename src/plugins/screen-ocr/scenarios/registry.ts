import type { ScenarioMetadata } from './contract';
import { jiraIssueTimeline } from './jira-issue-timeline/metadata';

export const scenarioRegistry: readonly ScenarioMetadata[] = [
    jiraIssueTimeline,
];
