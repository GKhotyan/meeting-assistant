import type { Plugin, PluginContext, PluginEvent, ContextFragment, SummaryContext } from '../plugin-sdk';
import { PluginRegistry } from './registry';
import { PluginStateStore, type PluginState } from './state-store';
import { bounded } from './hook-runner';
import { AppError } from '../core/meetings/types';
export class PluginManager {
    private registry: PluginRegistry;
    private store: PluginStateStore;
    private states: Record<string, PluginState> = {};
    private stateError?: string;
    private revisions = new Map<string, number>();
    private active = new Set<string>();
    private errors = new Map<string, string>();
    private queue: Promise<unknown> = Promise.resolve();
    private startup?: Promise<void>;
    private shutdown?: Promise<void>;
    private closing = false;
    constructor(root: string, plugins: Plugin[], private context: (id: string) => PluginContext, private timeout = 3000) {
        this.registry = new PluginRegistry(plugins);
        this.store = new PluginStateStore(root);
        try {
            this.states = this.store.read();
        }
        catch {
            this.stateError = 'Plugin settings are unavailable. Restore settings/plugins.json and restart the application.';
        }
    }
    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(operation);
        this.queue = result.catch(() => { });
        return result;
    }
    private plugin(id: string) {
        const plugin = this.registry.entries.get(id);
        if (!plugin)
            throw new AppError(404, 'Plugin not found');
        return plugin;
    }
    catalog() {
        return [...this.registry.entries.values()].map(plugin => {
            const manifest = structuredClone(plugin.manifest), id = manifest.id;
            return { ...manifest, enabled: !!this.states[id]?.enabled,
                status: this.active.has(id) ? 'active' : this.stateError || this.errors.has(id) ? 'error' : 'disabled',
                error: this.stateError ?? this.errors.get(id),
                uiContributions: this.active.has(id) ? manifest.uiContributions : [] };
        });
    }
    get(id: string) { this.plugin(id); return this.catalog().find(plugin => plugin.id === id)!; }
    getStatus(id: string) { const { status, error } = this.get(id); return { status, error }; }
    settings(id: string) { this.plugin(id); return structuredClone(this.states[id]?.settings ?? {}); }
    private async activate(id: string) {
        if (this.active.has(id) || this.closing)
            return;
        const plugin = this.plugin(id);
        try {
            const context = this.context(id);
            await bounded(async (signal) => {
                await plugin.validateConfiguration?.(context, signal);
                signal.throwIfAborted();
                await plugin.activate?.(context, signal);
            }, this.timeout);
            this.active.add(id);
            this.errors.delete(id);
        }
        catch {
            this.errors.set(id, 'Plugin activation or configuration failed.');
            try {
                await bounded(signal => plugin.deactivate?.(this.context(id), signal), this.timeout);
            }
            catch { }
        }
    }
    start(): Promise<void> {
        return this.startup ??= this.enqueue(async () => {
            if (this.stateError || this.closing)
                return;
            for (const id of [...this.registry.entries.keys()].sort())
                if (this.states[id]?.enabled)
                    await this.activate(id);
        });
    }
    setEnabled(id: string, enabled: boolean) {
        this.plugin(id);
        if (typeof enabled !== 'boolean')
            throw new AppError(400, 'enabled must be a boolean');
        return this.enqueue(async () => {
            if (this.closing)
                throw new AppError(409, 'Plugins are shutting down');
            if (this.stateError)
                throw new AppError(409, this.stateError);
            const next = { ...this.states, [id]: { enabled, settings: this.states[id]?.settings ?? {} } };
            try {
                this.store.write(next);
            }
            catch {
                throw new AppError(409, 'Cannot save plugin settings. Check storage and restore settings/plugins.json if damaged.');
            }
            this.states = next;
            if (!enabled || !this.active.has(id))
                this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
            if (enabled)
                await this.activate(id);
            else {
                const wasActive = this.active.delete(id);
                this.errors.delete(id);
                if (wasActive) {
                    try {
                        await bounded(signal => this.plugin(id).deactivate?.(this.context(id), signal), this.timeout);
                    }
                    catch {
                        this.errors.set(id, 'Plugin deactivation failed.');
                    }
                }
            }
            return this.get(id);
        });
    }
    async dispatch(event: PluginEvent) {
        for (const id of [...this.active].sort()) {
            if (this.closing || !this.active.has(id))
                continue;
            try {
                await bounded(signal => this.plugin(id).onEvent?.(structuredClone(event), this.context(id), signal), this.timeout);
            }
            catch { /* Optional observers cannot fail an already persisted operation. */ }
        }
    }
    async beforeSummaryGeneration(meetingId: string): Promise<SummaryContext> {
        const fragments: ContextFragment[] = [], warnings = new Set<string>();
        let bytes = 0;
        for (const id of [...this.active].sort()) {
            if (this.closing || !this.active.has(id))
                continue;
            const revision = this.revisions.get(id);
            try {
                const items = await bounded(signal => this.plugin(id).beforeSummaryGeneration?.(meetingId, this.context(id), signal) ?? [], this.timeout);
                if (this.closing || !this.active.has(id) || this.revisions.get(id) !== revision)
                    continue;
                if (!Array.isArray(items))
                    throw Error('Invalid hook result');
                if (items.length > 64)
                    warnings.add('Some plugin context was omitted because it exceeded extension limits.');
                for (const item of items.slice(0, 64)) {
                    if (!item || typeof item.source !== 'string' || typeof item.content !== 'string' || !item.content.trim())
                        continue;
                    const links = Array.isArray(item.links) ? item.links.filter(link => typeof link === 'string' && link.length <= 2048 && /^https?:\/\//.test(link)).slice(0, 8) : undefined;
                    const fragment = { pluginId: id, source: item.source, content: item.content, ...(links?.length ? { links } : {}) };
                    const size = Buffer.byteLength(JSON.stringify(fragment));
                    if (size > 8192 || bytes + size > 16384) {
                        warnings.add('Some plugin context was omitted because it exceeded extension limits.');
                        continue;
                    }
                    fragments.push(fragment);
                    bytes += size;
                }
            }
            catch {
                warnings.add('Some plugin context could not be loaded. The summary uses available sources.');
            }
        }
        return { fragments, warnings: [...warnings] };
    }
    async route(id: string, path: string, meetingId: string) {
        const plugin = this.plugin(id);
        if (this.closing || !this.active.has(id))
            throw new AppError(409, 'Plugin is disabled');
        const route = plugin.routes?.find(route => route.path === path);
        if (!route)
            throw new AppError(404, 'Plugin endpoint not found');
        const revision = this.revisions.get(id), context = this.context(id);
        if (!/^[a-zA-Z0-9-]+$/.test(meetingId) || !context.meetings.get(meetingId))
            throw new AppError(404, 'Session not found');
        try {
            const result = await bounded(signal => route.handle(context, meetingId, signal), this.timeout);
            if (this.closing || !this.active.has(id) || this.revisions.get(id) !== revision)
                throw new AppError(409, 'Plugin is disabled');
            return result;
        }
        catch (error) {
            if (error instanceof AppError)
                throw error;
            throw new AppError(502, 'Plugin request failed');
        }
    }
    close(): Promise<void> {
        this.closing = true;
        return this.shutdown ??= this.enqueue(async () => {
            for (const id of [...this.active]) {
                this.active.delete(id);
                this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
                try {
                    await bounded(signal => this.plugin(id).deactivate?.(this.context(id), signal), this.timeout);
                }
                catch { }
            }
        });
    }
}
