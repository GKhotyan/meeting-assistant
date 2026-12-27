import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'issue-insights',
    name: 'Issue Insights',
    version: '1.0.0',
    description: 'Store structured issue observations locally. Extraction and viewing are not available yet.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: [],
    uiContributions: [],
};
