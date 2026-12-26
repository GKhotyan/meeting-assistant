import type { PluginManifest } from './manifest';
import type { PluginContext } from './context';
import type { PluginEvent } from './events';
import type { ContextFragment } from './hooks';
import type { PlannedAutomationStep, PluginAutomationStep } from './automation';

/** A route conflict with a message safe to display to the caller. */
export class PluginRouteConflict extends Error {}

export class ImageRequestError extends PluginRouteConflict {
    constructor(message: string, readonly outcome: 'failed' | 'unknown', readonly isTimeout: boolean, readonly status?: number) {
        super(message);
    }
}

export interface MeetingPluginRoute {
    /** Fixed endpoint for a validated meeting. GET is read-only. POST requires an empty JSON object by default. */
    path: string;
    scope?: 'meeting';
    method?: 'GET' | 'POST';
    timeoutMs?: number;
    /** Explicit opt-in for a meeting POST whose handler validates its JSON fields. */
    acceptsInput?: true;
    handle(context: PluginContext, meetingId: string, signal: AbortSignal, input?: unknown): unknown | Promise<unknown>;
}
export interface SettingsPluginRoute {
    scope: 'settings';
    path: string;
    method: 'GET' | 'POST' | 'PUT';
    timeoutMs?: number;
    handle(context: PluginContext, input: unknown, signal: AbortSignal): unknown | Promise<unknown>;
}
export interface ProjectPluginRoute {
    scope: 'project';
    path: string;
    method: 'GET' | 'POST' | 'PUT';
    timeoutMs?: number;
    /** GET only. The host rejects undeclared, repeated and reserved query keys. */
    queryKeys?: readonly string[];
    /** Project ID comes from the path. Input is a GET query or a POST/PUT JSON object. */
    handle(context: PluginContext, projectId: string, signal: AbortSignal, input?: unknown): unknown | Promise<unknown>;
}
export type PluginRoute = MeetingPluginRoute | SettingsPluginRoute | ProjectPluginRoute;

export interface Plugin {
    manifest: PluginManifest;
    activate?(context: PluginContext, signal: AbortSignal): void | Promise<void>;
    deactivate?(context: PluginContext, signal: AbortSignal): void | Promise<void>;
    validateConfiguration?(context: PluginContext, signal: AbortSignal): void | Promise<void>;
    onEvent?(event: PluginEvent, context: PluginContext, signal: AbortSignal): void | Promise<void>;
    beforeSummaryGeneration?(meetingId: string, context: PluginContext, signal: AbortSignal): Omit<ContextFragment, 'pluginId'>[] | Promise<Omit<ContextFragment, 'pluginId'>[]>;
    /** Pure, local availability check for tabs marked requiresMeetingData. */
    meetingTabAvailable?(context: PluginContext, meetingId: string, tabId: string): boolean;
    routes?: readonly PluginRoute[];
    automationSteps?: readonly PluginAutomationStep[];
    plannedAutomationSteps?: readonly PlannedAutomationStep[];
}
