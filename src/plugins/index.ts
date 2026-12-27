import { createIssueInsights, type InsightsLifecycle } from './issue-insights/backend';
import { transcriptStatistics } from './transcript-statistics/backend';
import { jiraTimelineReportKey } from './screen-ocr/scenarios/jira-issue-timeline/report';
import { analysisKeys } from './ai-screen-analysis/scenarios/jira-issue-keys';
import { transcriptSourceId } from './jira/transcript';
import { issuesKey } from './jira/meeting-issues';
import { draftKey } from './jira/issue-updates';
import { createScreenOcr } from './screen-ocr/backend';
import { createAiScreenAnalysis } from './ai-screen-analysis/backend';
import { createJiraAnalytics, type AnalyticsPorts } from './jira-analytics/backend';
import { additionalKey, type AdditionalPorts } from './jira/additional';
import { createJira } from './jira/backend';
import { createOutgoingWebhooks } from './outgoing-webhooks/backend';
export { additionalKey };
export type { AdditionalReader } from './jira/additional';
export { jiraSummaryFormatting } from './jira/summary-additions';

export const createBuiltInPlugins = (jiraFetch?: typeof fetch, onActivity?: (id: string, busy: boolean) => void,
    analytics?: () => AnalyticsPorts, insights?: InsightsLifecycle, additional?: AdditionalPorts) => [
    transcriptStatistics, createScreenOcr(onActivity), createAiScreenAnalysis(onActivity), createJira(jiraFetch, onActivity, additional), createOutgoingWebhooks(onActivity),
    createJiraAnalytics(analytics), createIssueInsights(insights),
];

// Static ownership index, independent of activation, credentials and readable source reports.
// Webhook delivery records have a separate lifetime and must survive meeting deletion.
export function meetingDataKeys(meetingId: string, jiraSources: readonly string[]) {
    const issueKeys = [...jiraSources, transcriptSourceId].flatMap(source =>
        [issuesKey(meetingId, source), draftKey(meetingId, source)]);
    return [
        { plugin: 'screen-ocr', keys: [jiraTimelineReportKey(meetingId)] },
        { plugin: 'ai-screen-analysis', keys: analysisKeys(meetingId) },
        { plugin: 'jira', keys: [additionalKey(meetingId), ...issueKeys] },
    ];
}
