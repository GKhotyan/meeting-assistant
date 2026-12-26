import { WorkLifecycle, untilCancelled } from '../core/work-lifecycle';
import type { Plugin, PluginContext, PluginEvent, ContextFragment, SummaryContext, AutomationStepDescriptor } from '../plugin-sdk';
import { PluginRouteConflict } from '../plugin-sdk';
import { PluginRegistry } from './registry';
import { PluginStateStore, type PluginState } from './state-store';
import { bounded } from './hook-runner';
import { AppError } from '../core/meetings/types';
import { ConfigurationLoadError } from '../core/configuration-load';

function fragmentMetadata(item: Omit<ContextFragment, 'pluginId'>) {
    const links = Array.isArray(item.links)
        ? item.links.filter(link => typeof link === 'string' && link.length <= 2048 && /^https?:\/\//.test(link)).slice(0, 8)
        : undefined;
    return {
        ...(links?.length && { links }),
        ...(typeof item.kind === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(item.kind) && { kind: item.kind }),
        ...(item.finalOnly === true && { finalOnly: true as const }),
        ...(item.includeTranscriptTiming === true && { includeTranscriptTiming: true as const }),
    };
}

export class PluginManager {
    private registry: PluginRegistry;
    private store: PluginStateStore;
    private states: Record<string, PluginState> = {};
    private stateError?: string;
    private revisions = new Map<string, number>();
    private active = new Map<string, AbortController>();
    private errors = new Map<string, string>();
    private queue: Promise<unknown> = Promise.resolve();
    private startup?: Promise<void>;
    private shutdown?: Promise<void>;
    private closed = false;
    private get closing() { return this.closed || this.work.stopping.aborted; }

    private invoke<T>(operation: (signal: AbortSignal) => Promise<T> | T, timeout: number) {
        return this.work.track(bounded(signal => {
            if (this.closing) throw new AppError(503, 'Plugins are shutting down');
            return operation(AbortSignal.any([signal, this.work.cancellation]));
        }, timeout));
    }
    constructor(root: string, plugins: Plugin[], private context: (id: string) => PluginContext, private timeout = 3000,
        private assertMeetingWritable?: (meetingId: string) => void, private work = new WorkLifecycle()) {
        this.registry = new PluginRegistry(plugins);
        this.store = new PluginStateStore(root);
        try {
            this.states = this.store.read();
        }
        catch (error) {
            if (!(error instanceof ConfigurationLoadError)) throw error;
            this.stateError = error.message;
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
                // A disable/enable cycle can happen entirely between two browser polls.
                ...(this.active.has(id) && manifest.uiContributions.some(tab => tab.type === 'project-tab') &&
                    { activationRevision: this.revisions.get(id) ?? 0 }),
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
            const activated = await this.invoke(async (signal) => {
                await plugin.validateConfiguration?.(context, signal);
                signal.throwIfAborted();
                if (this.closing) return false;
                await plugin.activate?.(context, signal);
                return true;
            }, this.timeout);
            if (!activated) return;
            this.active.set(id, new AbortController());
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
            catch (error) {
                if (error instanceof ConfigurationLoadError) throw error;
                throw new AppError(409, 'Cannot save plugin settings. Check storage and restore settings/plugins.json if damaged.');
            }
            this.states = next;
            if (!enabled || !this.active.has(id))
                this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
            if (enabled)
                await this.activate(id);
            else {
                const activation = this.active.get(id);
                this.active.delete(id);
                activation?.abort();
                this.errors.delete(id);
                if (activation) {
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
        for (const id of [...this.active.keys()].sort()) {
            if (this.closing || !this.active.has(id))
                continue;
            try {
                await this.invoke(signal => this.plugin(id).onEvent?.(structuredClone(event), this.context(id), signal), this.timeout);
            }
            catch { /* Optional observers cannot fail an already persisted operation. */ }
        }
    }
    summarySources() {
        return [...this.active.keys()].sort().filter(id => this.plugin(id).beforeSummaryGeneration)
            .map(id => ({ id, revision: this.revisions.get(id) ?? 0 }));
    }
    async beforeSummaryGeneration(meetingId: string): Promise<SummaryContext> {
        const fragments: ContextFragment[] = [], warnings = new Set<string>();
        let bytes = 0;
        for (const { id, revision } of this.summarySources()) {
            if (this.closing || !this.active.has(id) || (this.revisions.get(id) ?? 0) !== revision)
                continue;
            try {
                // Form previews and generation both read saved data only.
                const context = { ...this.context(id), imageAnalysis: undefined, summaryTextAnalysis: undefined, outgoingWebhooks: undefined };
                const items = await this.invoke(signal => this.plugin(id).beforeSummaryGeneration?.(meetingId, context, signal) ?? [], this.timeout);
                if (this.closing || !this.active.has(id) || (this.revisions.get(id) ?? 0) !== revision)
                    continue;
                if (!Array.isArray(items))
                    throw Error('Invalid hook result');
                if (items.length > 64)
                    warnings.add('Some plugin context was omitted because it exceeded extension limits.');
                for (const item of items.slice(0, 64)) {
                    if (!item || typeof item.source !== 'string' || typeof item.content !== 'string' || !item.content.trim())
                        continue;
                    const fragment: ContextFragment = {
                        pluginId: id, source: item.source, content: item.content,
                        ...fragmentMetadata(item),
                    };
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
    automationCatalog(): AutomationStepDescriptor[] {
        if (this.closing) return [];
        return [...this.active.keys()].flatMap(id => {
            const plugin = this.plugin(id);
            const describe = ({ id: stepId, title, choices }: AutomationStepDescriptor): AutomationStepDescriptor => ({
                id: id + ':' + stepId, title,
                ...(choices ? { choices: structuredClone(choices) } : {}),
            });
            return [
                ...(plugin.automationSteps ?? []).map(describe),
                ...(plugin.plannedAutomationSteps ?? []).map(step => ({ ...describe(step), planned: true as const })),
            ];
        });
    }
    async runAutomationStep(id: string, meetingId: string, choice: string | undefined, workflowSignal: AbortSignal, verify?: () => void): Promise<ContextFragment[]> {
        const [pluginId, stepId] = id.split(':');
        const plugin = this.plugin(pluginId), activation = this.active.get(pluginId);
        if (this.closing || !activation) throw new AppError(409, 'Plugin is disabled.');
        const step = plugin.automationSteps?.find(step => step.id === stepId);
        if (!step || (step.choices ? !step.choices.some(item => item.id === choice) : choice !== undefined))
            throw new AppError(409, 'This automation step or scenario is unavailable.');
        const context = this.context(pluginId);
        this.assertMeetingWritable?.(meetingId);
        if (!context.meetings.get(meetingId)) throw new AppError(404, 'Session not found');
        try {
            const result = await this.invoke(signal => {
                const taskSignal = AbortSignal.any([signal, workflowSignal, activation.signal]);
                taskSignal.throwIfAborted();
                verify?.();
                return step.run(context, meetingId, choice, taskSignal);
            }, step.timeoutMs ?? this.timeout);
            if (this.closed || activation.signal.aborted) throw new AppError(409, 'Plugin is disabled.');
            workflowSignal.throwIfAborted();
            let bytes = 0;
            return result.slice(0, 64).flatMap(item => {
                if (typeof item.source !== 'string' || typeof item.content !== 'string' || !item.content.trim()) return [];
                const fragment: ContextFragment = {
                    pluginId, source: item.source, content: item.content,
                    ...fragmentMetadata(item),
                };
                const size = Buffer.byteLength(JSON.stringify(fragment));
                if (size > 8192 || bytes + size > 16384) return [];
                bytes += size;
                return [fragment];
            });
        } catch (error) {
            if (activation.signal.aborted) throw new AppError(409, 'Plugin is disabled.');
            if (error instanceof PluginRouteConflict) throw new AppError(409, error.message);
            throw new AppError(502, 'The plugin automation step failed.');
        }
    }
    meetingTabs(meetingId: string): string[] | undefined {
        const tabs: string[] = [];
        let conditional = false;
        for (const id of this.active.keys()) {
            const plugin = this.plugin(id);
            for (const contribution of plugin.manifest.uiContributions) {
                if (contribution.type !== 'meeting-tab' || !contribution.requiresMeetingData)
                    continue;
                conditional = true;
                try {
                    if (plugin.meetingTabAvailable?.(this.context(id), meetingId, contribution.id))
                        tabs.push('plugin-' + id + '-' + contribution.id);
                }
                catch { /* An unreadable plugin result does not block the meeting. */ }
            }
        }
        return conditional ? tabs : undefined;
    }
    routeMetadata(id: string, path: string) {
        const routes = this.plugin(id).routes?.filter(route => route.path === path) ?? [];
        const get = routes.find(route => route.method === 'GET');
        return {
            scope: routes[0]?.scope ?? 'meeting',
            ...(get?.scope === 'project' && { queryKeys: [...(get.queryKeys ?? [])] }),
            acceptsPostInput: routes.some(route => route.method === 'POST' && 'acceptsInput' in route && route.acceptsInput),
        };
    }
    route(id: string, path: string, meetingId: string, method = 'GET', readInput?: () => Promise<unknown>) {
        return this.dispatchRoute(meetingId ? 'meeting' : 'settings', id, path, meetingId, method, readInput);
    }
    routeProject(id: string, path: string, projectId: string, method = 'GET', readInput?: () => Promise<unknown>, signal?: AbortSignal) {
        return this.dispatchRoute('project', id, path, projectId, method, readInput, signal);
    }
    private async dispatchRoute(scope: 'meeting' | 'settings' | 'project', id: string, path: string, resourceId: string,
        method: string, readInput?: () => Promise<unknown>, caller?: AbortSignal) {
        const plugin = this.plugin(id), activation = this.active.get(id);
        if (this.closing || !activation)
            throw new AppError(409, 'Plugin is disabled');
        const routes = plugin.routes?.filter(route => route.path === path && (route.scope ?? 'meeting') === scope);
        if (!routes?.length)
            throw new AppError(404, 'Plugin endpoint not found');
        if (scope === 'project' && !/^[a-zA-Z0-9-]+$/.test(resourceId))
            throw new AppError(404, 'Project not found');
        if (caller?.aborted) throw new AppError(409, 'Plugin request cancelled');
        const input = readInput ? await readInput() : undefined;
        if (this.closing || activation.signal.aborted)
            throw new AppError(409, 'Plugin is disabled');
        if (caller?.aborted) throw new AppError(409, 'Plugin request cancelled');
        const route = routes.find(route => (route.method ?? 'GET') === method);
        if (!route)
            throw new AppError(405, 'Method not allowed');
        const context = this.context(id);
        if (scope === 'meeting') {
            if (method !== 'GET') this.assertMeetingWritable?.(resourceId);
            if (!/^[a-zA-Z0-9-]+$/.test(resourceId) || !context.meetings.get(resourceId))
                throw new AppError(404, 'Session not found');
        }
        try {
            const result = await this.invoke(signal => {
                const requestSignal = AbortSignal.any(caller ? [signal, activation.signal, caller] : [signal, activation.signal]);
                requestSignal.throwIfAborted();
                if (route.scope === 'project')
                    return untilCancelled(Promise.resolve(route.handle(context, resourceId, requestSignal, input)), requestSignal);
                return route.scope === 'settings' ? route.handle(context, input, requestSignal) :
                    route.handle(context, resourceId, requestSignal, route.acceptsInput ? input : undefined);
            }, route.timeoutMs ?? this.timeout);
            if (this.closed || activation.signal.aborted)
                throw new AppError(409, 'Plugin is disabled');
            if (caller?.aborted || (scope === 'project' && this.work.cancellation.aborted))
                throw new AppError(409, 'Plugin request cancelled');
            return result;
        }
        catch (error) {
            if (this.closed || activation.signal.aborted)
                throw new AppError(409, 'Plugin is disabled');
            if (caller?.aborted) throw new AppError(409, 'Plugin request cancelled');
            if (error instanceof PluginRouteConflict)
                throw new AppError(409, error.message);
            if (error instanceof AppError)
                throw error;
            throw new AppError(502, 'Plugin request failed');
        }
    }
    close(): Promise<void> {
        this.closed = true;
        return this.shutdown ??= this.enqueue(async () => {
            await Promise.all([...this.active].map(async ([id, activation]) => {
                this.active.delete(id);
                activation.abort();
                this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
                try {
                    await bounded(signal => this.plugin(id).deactivate?.(this.context(id), signal), this.timeout);
                }
                catch { }
            }));
        });
    }
}
