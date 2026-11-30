import type { Plugin } from '../plugin-sdk';
import { PLUGIN_API_VERSION, pluginIdPattern } from '../plugin-sdk';
export class PluginRegistry {
    readonly entries = new Map<string, Plugin>();
    constructor(plugins: Plugin[]) {
        const fields = new Set(['id', 'name', 'version', 'description', 'enabledByDefault', 'pluginApiVersion', 'capabilities', 'uiContributions', 'dependencies']);
        for (const plugin of plugins) {
            const manifest = plugin.manifest;
            if (!manifest || Object.keys(manifest).some(key => !fields.has(key)) ||
                !pluginIdPattern.test(manifest.id) || manifest.id.length > 80 || manifest.pluginApiVersion !== PLUGIN_API_VERSION ||
                ![manifest.name, manifest.version, manifest.description].every(value => typeof value === 'string' && value.trim() && value.length <= 2048) ||
                typeof manifest.enabledByDefault !== 'boolean' || !Array.isArray(manifest.capabilities) || !manifest.capabilities.every(value => typeof value === 'string') ||
                !Array.isArray(manifest.uiContributions))
                throw Error('Invalid plugin manifest');
            if (this.entries.has(manifest.id))
                throw Error('Duplicate plugin ID: ' + manifest.id);
            if (manifest.dependencies?.length)
                throw Error('Plugin dependencies are not supported yet');
            const routes = new Set<string>();
            for (const route of plugin.routes ?? []) {
                if (!/^[a-z][a-z0-9-]*$/.test(route.path) || route.path === 'enabled' || routes.has(route.path) || typeof route.handle !== 'function')
                    throw Error('Invalid plugin route');
                routes.add(route.path);
            }
            const contributions = new Set<string>();
            for (const contribution of manifest.uiContributions) {
                if (contribution.type !== 'meeting-tab' || !pluginIdPattern.test(contribution.id) || contribution.id.length > 80 || !contribution.title || contributions.has(contribution.id))
                    throw Error('Invalid UI contribution');
                contributions.add(contribution.id);
            }
            this.entries.set(manifest.id, plugin);
        }
    }
}
