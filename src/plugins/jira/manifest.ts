import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'jira',
    name: 'Jira Cloud',
    version: '1.0.0',
    description: 'Fetch Jira issues from transcripts or screen analyses. Optionally save project issues by status or JQL when recording starts.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: ['jira-timeline:read', 'jira-cloud:read', 'jira-cloud:write-meeting-comment'],
    uiContributions: [
        { type: 'settings', id: 'connection', title: 'Jira connection' },
        { type: 'meeting-tab', id: 'issues', title: 'Jira', automationStep: 'issues' },
        { type: 'meeting-tab', id: 'prepare-updates', title: 'Prepare Jira updates', requiresMeetingData: true,
            automationStep: 'prepare-issue-updates' },
    ],
};
