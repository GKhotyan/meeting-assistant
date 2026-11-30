import type { UIContribution } from './ui';
export const PLUGIN_API_VERSION = 1;
export const pluginIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export interface PluginManifest {
    id: string;
    name: string;
    version: string;
    description: string;
    enabledByDefault: boolean;
    pluginApiVersion: 1;
    capabilities: readonly string[];
    uiContributions: readonly UIContribution[];
    dependencies?: readonly string[];
}
