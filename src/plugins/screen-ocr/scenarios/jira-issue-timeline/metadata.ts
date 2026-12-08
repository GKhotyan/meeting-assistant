import type { ScenarioMetadata } from '../contract';

export const jiraIssueTimeline = {
    id: 'jira-issue-timeline',
    title: 'Jira issue timeline',
    description: 'Find matching Jira issue keys in the open issue title and the browser address bar, then list the timestamps when each issue appeared on screen.',
    availability: 'available',
} as const satisfies ScenarioMetadata;
