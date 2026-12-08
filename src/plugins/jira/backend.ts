import { PluginRouteConflict, type JiraCloudConnection, type Plugin } from '../../plugin-sdk';
import { jiraClient, parseConnection, savedConnection } from './client';
import { manifest } from './manifest';
import { createMeetingIssues } from './meeting-issues';
import { projectRoutes } from './project';

const metadata = (config?: JiraCloudConnection) => ({
    configured: Boolean(config), baseUrl: config?.baseUrl ?? '', email: config?.email ?? '',
});

export function createJira(transport: typeof fetch = fetch): Plugin {
    const issues = createMeetingIssues(transport);
    return {
        manifest,
        automationSteps: [{
            id: 'issues', title: 'Fetch Jira issues', timeoutMs: 16000,
            async run(context, meetingId, _, signal) {
                if (!context.jira?.hasIssueTimeline(meetingId))
                    throw new PluginRouteConflict('Run the Jira issue timeline scenario in Screen OCR before fetching Jira issues.');
                const result = await issues.fetch(context, meetingId, signal, false);
                if (!result.configured) throw new PluginRouteConflict('Save a Jira connection first.');
                if (result.unavailable.length)
                    throw new PluginRouteConflict('Some Jira issues could not be loaded. Check the Jira connection and project permissions.');
                return result.issues.map(({ key, summary, status }) => ({
                    source: 'Jira Cloud',
                    content: JSON.stringify({ key, title: summary, status }),
                }));
            },
        }],
        meetingTabAvailable: (context, meetingId) => Boolean(context.jira?.issueKeys(meetingId).length),
        routes: [
            ...projectRoutes(transport),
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
            {
                path: 'issues', method: 'POST', timeoutMs: 16000,
                async handle(context, meetingId, signal) {
                    return issues.fetch(context, meetingId, signal, true);
                },
            },
        ],
    };
}
