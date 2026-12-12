import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'ai-screen-analysis',
    name: 'AI Screen Analysis',
    version: '1.0.0',
    description: 'Analyze saved meeting screenshots with an AI model and extract Jira issue keys.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: ['screenshots:read', 'llm:analyze-image'],
    uiContributions: [
        { type: 'settings', id: 'model', title: 'Analysis model' },
        { type: 'meeting-tab', id: 'analysis', title: 'AI Screen Analysis', requiresMeetingData: true },
    ],
};
