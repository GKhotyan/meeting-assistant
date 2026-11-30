import { ScopedStore } from '../infrastructure/storage/scoped-store';
import { pluginIdPattern } from '../plugin-sdk';
export interface PluginState {
    enabled: boolean;
    settings: Record<string, unknown>;
}
export class PluginStateStore {
    private store: ScopedStore;
    constructor(root: string) { this.store = new ScopedStore(root); }
    read(): Record<string, PluginState> {
        try {
            const data = this.store.read(['settings', 'plugins.json']) as {
                version: number;
                plugins: Record<string, PluginState>;
            } | undefined;
            if (data === undefined)
                return {};
            if (!data || data.version !== 1 || !data.plugins || typeof data.plugins !== 'object' || Array.isArray(data.plugins))
                throw Error();
            for (const [id, p] of Object.entries(data.plugins))
                if (!pluginIdPattern.test(id) || !p || typeof p.enabled !== 'boolean' || !p.settings || typeof p.settings !== 'object' || Array.isArray(p.settings))
                    throw Error();
            return data.plugins;
        }
        catch (e) {
            if ((e as Error).message.startsWith('Unsafe'))
                throw e;
            throw Error('Cannot read plugin settings. Restore settings/plugins.json from backup.');
        }
    }
    write(plugins: Record<string, PluginState>) { this.read(); this.store.write(['settings', 'plugins.json'], { version: 1, plugins }); }
}
