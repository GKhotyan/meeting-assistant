import type { PluginManifest } from './manifest';
import type { PluginContext } from './context';
import type { PluginEvent } from './events';
import type { ContextFragment } from './hooks';
export interface PluginRoute {
    /** A fixed read-only endpoint, called with a validated, accessible meeting. */
    path: string;
    handle(context: PluginContext, meetingId: string, signal: AbortSignal): unknown | Promise<unknown>;
}
export interface Plugin {
    manifest: PluginManifest;
    activate?(context: PluginContext, signal: AbortSignal): void | Promise<void>;
    deactivate?(context: PluginContext, signal: AbortSignal): void | Promise<void>;
    validateConfiguration?(context: PluginContext, signal: AbortSignal): void | Promise<void>;
    onEvent?(event: PluginEvent, context: PluginContext, signal: AbortSignal): void | Promise<void>;
    beforeSummaryGeneration?(meetingId: string, context: PluginContext, signal: AbortSignal): Omit<ContextFragment, 'pluginId'>[] | Promise<Omit<ContextFragment, 'pluginId'>[]>;
    routes?: readonly PluginRoute[];
}
