import { PluginRouteConflict, type JiraCloudConnection, type Plugin } from '../../plugin-sdk';
import { jiraClient, parseConnection, savedConnection } from './client';
import { manifest } from './manifest';
import { createIssueUpdates, prepareIssueUpdates } from './issue-updates';
import { createMeetingIssues, issueSources, publicResult } from './meeting-issues';
import { projectRoutes } from './project';
import { additionalIssues, type AdditionalPorts } from './additional';
import { candidateFragments, summaryFragments } from './summary-context';

const metadata = (config?: JiraCloudConnection) => ({
    configured: Boolean(config), baseUrl: config?.baseUrl ?? '', email: config?.email ?? '',
});

export function createJira(transport: typeof fetch = fetch, onActivity?: (id: string, busy: boolean) => void, ports?: AdditionalPorts): Plugin {
    const additional = ports && additionalIssues(ports, transport);
    const issues = createMeetingIssues(transport, onActivity, additional?.meetingProof, ports?.checkCards);
    const updates = createIssueUpdates(issues, transport, onActivity);
    return {
        manifest,
        activate: additional?.activate,
        deactivate: additional?.deactivate,
        beforeSummaryGeneration(meetingId, context) {
            const cached = issues.cached(context, meetingId);
            const saved = additional?.read(meetingId, 'summary');
            const fragments = summaryFragments(cached);
            return saved ? [...fragments, ...candidateFragments(saved, cached)] : fragments;
        },
        automationSteps: [{
            id: 'issues', title: 'Fetch Jira issues from screenshots', timeoutMs: 16000,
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
        meetingTabAvailable: (context, meetingId, tabId) => tabId === 'issues' ||
            (Boolean(context.summaries.get(meetingId)?.text.trim()) && issueSources(context, meetingId).some(source => source.keys.length > 0)),
        routes: [
            ...projectRoutes(transport),
            ...(additional?.routes ?? []),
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
                    const options = input as { source?: unknown; formVersion?: unknown } | undefined;
                    if (!options || typeof options.source !== 'string' || Object.keys(options).some(key => key !== 'source' && key !== 'formVersion'))
                        throw new PluginRouteConflict('Choose a saved analysis source.');
                    return publicResult(await issues.fetch(context, meetingId, signal, { source: options.source, formVersion: options.formVersion }));
                },
            },
            {
                path: 'fetch-issue-sources', method: 'POST', acceptsInput: true, timeoutMs: 16000,
                async handle(context, meetingId, signal, input) {
                    const selections = (input as { selections?: unknown })?.selections;
                    if (!Array.isArray(selections) || !selections.length || selections.length > 3 ||
                        !selections.every(item => item && typeof item.source === 'string' &&
                            typeof item.formVersion === 'string') ||
                        new Set(selections.map(item => item.source)).size !== selections.length)
                        throw new PluginRouteConflict('Review the Jira issue sources and destination again.');
                    return issues.fetchSources(context, meetingId, signal,
                        selections.map(({ source, formVersion }) => ({ source, formVersion })));
                },
            },
            {
                path: 'issues', method: 'POST', acceptsInput: true, timeoutMs: 16000,
                async handle(context, meetingId, signal, input) {
                    if (Object.keys(input ?? {}).some(key => key !== 'formVersion'))
                        throw new PluginRouteConflict('Refresh the Jira tab and review the issue source.');
                    const formVersion = (input as { formVersion?: unknown })?.formVersion;
                    return publicResult(await issues.fetch(context, meetingId, signal, { formVersion }));
                },
            },
        ],
    };
}
