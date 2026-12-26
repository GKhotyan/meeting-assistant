import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'jira-analytics',
    name: 'Jira Analytics',
    version: '1.0.0',
    description: 'Analyze delivery performance using Jira issue history, cycle time distributions and percentiles.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: ['jira:read-project'],
    uiContributions: [{ type: 'project-tab', id: 'analytics', title: 'Analytics' }],
};
