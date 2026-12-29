import { PluginRouteConflict, type Plugin, type PluginContext } from '../../plugin-sdk';
import { manifest } from './manifest';

export type ExtractionForm = { force: boolean; useDefaults: true } | {
    provider: string; model: string; effort: string; force: boolean;
};
export interface InsightsLifecycle {
    activate(signal: AbortSignal): Promise<void>;
    deactivate(): Promise<void>;
    status(mid: string, signal: AbortSignal): Promise<unknown>;
    observations(mid: string, signal: AbortSignal): Promise<unknown>;
    preview(mid: string, signal: AbortSignal, form: ExtractionForm): Promise<unknown>;
    start(mid: string, signal: AbortSignal, form: ExtractionForm, version: string): Promise<unknown>;
}

function form(raw: unknown, start: boolean) {
    const data = (raw ?? {}) as Record<string, unknown>;
    const { provider, model, effort, force, formVersion } = data;
    if (data.useDefaults === true && typeof force === 'boolean' &&
        Object.keys(data).every(k => k === 'useDefaults' || k === 'force' || (start && k === 'formVersion')) &&
        (!start || (typeof formVersion === 'string' && /^[a-f0-9]{64}$/.test(formVersion))))
        return { selection: { force, useDefaults: true as const }, version: String(formVersion) };
    if (Object.keys(data).some(k => !['provider', 'model', 'effort', 'force', ...(start ? ['formVersion'] : [])].includes(k)) ||
        typeof provider !== 'string' || !provider || provider.length > 128 ||
        typeof model !== 'string' || !model || model.length > 128 ||
        typeof effort !== 'string' || !effort || effort.length > 32 || typeof force !== 'boolean' ||
        (start && (typeof formVersion !== 'string' || !/^[a-f0-9]{64}$/.test(formVersion))))
        throw new PluginRouteConflict('Review the extraction settings and try again.');
    return { selection: { provider, model, effort, force }, version: String(formVersion) };
}

export function createIssueInsights(host?: InsightsLifecycle): Plugin {
    const available = (status?: string) => status === 'completed';
    return {
        manifest,
        activate(_, signal) {
            if (!host) throw Error('Issue Insights is unavailable.');
            return host.activate(signal);
        },
        deactivate: () => host?.deactivate(),
        meetingTabAvailable: (ctx, mid) => available(ctx.meetings.get(mid)?.status),
        routes: [
            ...(['status', 'observations'] as const).map(path => ({
                path, timeoutMs: 30000,
                handle(ctx: PluginContext, mid: string, signal: AbortSignal) {
                    if (!available(ctx.meetings.get(mid)?.status)) throw new PluginRouteConflict('Choose a completed meeting.');
                    return host![path](mid, signal);
                },
            })),
            ...(['preview', 'start'] as const).map(path => ({
                path, method: 'POST' as const, acceptsInput: true as const, timeoutMs: 30000,
                handle(ctx: PluginContext, mid: string, signal: AbortSignal, raw?: unknown) {
                    if (!available(ctx.meetings.get(mid)?.status)) throw new PluginRouteConflict('Choose a completed meeting.');
                    const { selection, version } = form(raw, path === 'start');
                    return path === 'start' ? host!.start(mid, signal, selection, version) : host!.preview(mid, signal, selection);
                },
            })),
        ],
    };
}
