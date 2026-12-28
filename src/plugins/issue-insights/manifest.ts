import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'issue-insights',
    name: 'Issue Insights',
    version: '1.0.0',
    description: 'Store issue observations locally. Extract observations from a completed meeting using a selected AI model.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: [],
    uiContributions: [{ type: 'meeting-tab', id: 'extract', title: 'Extract Issue Insights', requiresMeetingData: true }],
};
