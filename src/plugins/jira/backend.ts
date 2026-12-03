import { PluginRouteConflict, type JiraCloudConnection, type Plugin, type PluginContext } from '../../plugin-sdk';
import { jiraClient, parseConnection } from './client';
import { manifest } from './manifest';

const metadata = (config?: JiraCloudConnection) => ({
    configured: Boolean(config), baseUrl: config?.baseUrl ?? '', email: config?.email ?? '',
});

function savedConnection(context: PluginContext) {
    const saved = context.jira?.connection.get();
    const validated = parseConnection(saved);
    if (saved && !validated) throw Error('Invalid saved Jira connection');
    return validated;
}

export function createJira(transport: typeof fetch = fetch): Plugin {
    async function loadMeetingIssues(context: PluginContext, meetingId: string, signal: AbortSignal, includeDescription = true) {
        const keys = context.jira?.issueKeys(meetingId) ?? [];
        const connection = savedConnection(context);
        if (!connection || !keys.length)
            return { configured: Boolean(connection), issues: [], unavailable: [] };

        const client = jiraClient(transport, connection, signal);
        const results: Awaited<ReturnType<typeof client.issue>>[] = [];
        let next = 0;
        async function loadIssues() {
            while (next < keys.length && !client.expired) {
                const index = next++;
                results[index] = await client.issue(keys[index], includeDescription);
            }
        }
        await Promise.all(Array.from({ length: Math.min(6, keys.length) }, loadIssues));
        return {
            configured: true,
            issues: results.filter(issue => issue !== undefined),
            unavailable: keys.filter((_, index) => !results[index]),
        };
    }
    return {
        manifest,
        automationSteps: [{
            id: 'issues', title: 'Fetch Jira issues', timeoutMs: 16000,
            async run(context, meetingId, _, signal) {
                if (!context.jira?.hasIssueTimeline(meetingId))
                    throw new PluginRouteConflict('Run the Jira issue timeline scenario in Screen OCR before fetching Jira issues.');
                const result = await loadMeetingIssues(context, meetingId, signal, false);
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
            {
                path: 'issues', method: 'POST', timeoutMs: 16000,
                async handle(context, meetingId, signal) {
                    return loadMeetingIssues(context, meetingId, signal);
                },
            },
        ],
    };
}
