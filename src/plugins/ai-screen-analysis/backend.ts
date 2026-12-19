import type { Plugin } from '../../plugin-sdk';
import { manifest } from './manifest';
import { requestPolicyRoutes } from './request-policy';
import { modelSettingsRoutes } from './model-settings';
import { createJiraIssueKeys, jiraIssueKeysScenario } from './scenarios/jira-issue-keys';

export function createAiScreenAnalysis(onActivity?: (id: string, busy: boolean) => void): Plugin {
    const jira = createJiraIssueKeys(onActivity);
    const scenarios = [jira];
    return {
        manifest,
        beforeSummaryGeneration: (meetingId, context) => jira.summaryContext(context, meetingId),
        automationSteps: [{
            id: 'analyze', title: 'AI Screen Analysis', timeoutMs: 3605000,
            choices: [{ id: jiraIssueKeysScenario, title: 'Extract Jira issue keys' }],
            async run(context, meetingId, _, signal) {
                await jira.automate(context, meetingId, signal);
                return jira.summaryContext(context, meetingId);
            },
        }],
        meetingTabAvailable(context, meetingId) {
            return Boolean(context.screenshots?.list(meetingId).length) ||
                scenarios.some(scenario => scenario.hasResult(context, meetingId));
        },
        routes: [...modelSettingsRoutes, ...requestPolicyRoutes, ...scenarios.flatMap(scenario => scenario.routes)],
        async deactivate() { await Promise.all(scenarios.map(scenario => scenario.stop())); },
    };
}
