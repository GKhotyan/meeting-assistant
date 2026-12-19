import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'outgoing-webhooks',
    name: 'Outgoing Webhooks',
    version: '1.0.0',
    description: 'Send a saved meeting summary to n8n on demand.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: ['outgoing-webhooks:send'],
    uiContributions: [
        { type: 'settings', id: 'connection', title: 'Webhook connection' },
        { type: 'meeting-tab', id: 'delivery', title: 'Webhook', requiresMeetingData: true, showWhenUnavailable: true },
    ],
};
