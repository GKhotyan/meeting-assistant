import type { PluginManifest } from '../../plugin-sdk';

export const manifest: PluginManifest = {
    id: 'screen-ocr',
    name: 'Screen OCR',
    version: '1.0.0',
    description: 'Preview recognition scenarios for saved meeting screenshots.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: ['screenshots:read'],
    uiContributions: [
        { type: 'meeting-tab', id: 'ocr', title: 'OCR', requiresRecordingFile: 'screenshot' },
    ],
};
