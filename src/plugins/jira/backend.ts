import { PluginRouteConflict, type JiraCloudConnection, type Plugin } from '../../plugin-sdk';
import { jiraClient, parseConnection, savedConnection } from './client';
import { manifest } from './manifest';
import { createIssueUpdates, prepareIssueUpdates } from './issue-updates';
import { createMeetingIssues, issueSources, publicResult } from './meeting-issues';
import { projectRoutes } from './project';
import { summaryFragments } from './summary-context';

const metadata = (config?: JiraCloudConnection) => ({
    configured: Boolean(config), baseUrl: config?.baseUrl ?? '', email: config?.email ?? '',
});

export function createJira(transport: typeof fetch = fetch, onActivity?: (id: string, busy: boolean) => void): Plugin {
    const issues = createMeetingIssues(transport, onActivity);
    const updates = createIssueUpdates(issues, onActivity);
    return {
        manifest,
        beforeSummaryGeneration: (meetingId, context) => summaryFragments(issues.cached(context, meetingId)),
        automationSteps: [{
            id: 'issues', title: 'Fetch Jira issues', timeoutMs: 16000,
            async run(context, meetingId, _, signal) {
                if (!context.jira?.hasIssueTimeline(meetingId))
                    throw new PluginRouteConflict('Run the Jira issue timeline scenario in Screen OCR before fetching Jira issues.');
                const result = await issues.fetch(context, meetingId, signal, { automated: true });
                if (!result.configured) throw new PluginRouteConflict('Save a Jira connection first.');
                if (result.unavailable.length)
                    throw new PluginRouteConflict('Some Jira issues could not be loaded. Check the Jira connection and project permissions.');
                return summaryFragments(issues.cached(context, meetingId, result.issues));
            },
        }],
        plannedAutomationSteps: [prepareIssueUpdates],
        async deactivate() { await updates.stop(); },
        meetingTabAvailable: (context, meetingId, tabId) => Boolean(issueSources(context, meetingId).length) &&
            (tabId !== 'prepare-updates' || Boolean(context.summaries.get(meetingId)?.text.trim())),
        routes: [
            ...projectRoutes(transport),
            ...updates.routes,
            {
                scope: 'settings', path: 'connection', method: 'GET',
                handle: context => metadata(savedConnection(context)),
            },
            {
                scope: 'settings', path: 'connection', method: 'PUT',
                handle(context, input) {
                    const connection = context.jira!.connection;
                    const config = parseConnection(input, savedConnection(context));
                    if (!config) return { valid: false,
                        message: 'Enter an atlassian.net site URL, an account email and an API token for that account.' };
                    connection.save(config);
                    return { valid: true, ...metadata(config) };
                },
            },
            {
                scope: 'settings', path: 'test-connection', method: 'POST', timeoutMs: 16000,
                async handle(context, _, signal) {
                    const config = savedConnection(context);
                    return config ? jiraClient(transport, config, signal).check() :
                        { valid: false, message: 'Save a Jira connection first.' };
                },
            },
            { path: 'issues', handle: issues.status },
            { path: 'issue-sources', handle: issues.sources },
            {
                path: 'issue-sources', method: 'POST', acceptsInput: true, timeoutMs: 16000,
                async handle(context, meetingId, signal, input) {
                    const options = input as { source?: unknown } | undefined;
                    if (!options || typeof options.source !== 'string' || Object.keys(options).length !== 1)
                        throw new PluginRouteConflict('Choose a saved analysis source.');
                    return publicResult(await issues.fetch(context, meetingId, signal, { source: options.source }));
                },
            },
            {
                path: 'issues', method: 'POST', timeoutMs: 16000,
                async handle(context, meetingId, signal) {
                    return publicResult(await issues.fetch(context, meetingId, signal));
                },
            },
        ],
    };
}
