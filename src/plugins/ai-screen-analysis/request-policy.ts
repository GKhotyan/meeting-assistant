import { ImageRequestError, PluginRouteConflict, type PluginContext, type PluginRoute } from '../../plugin-sdk';

interface RequestPolicy {
    maxAttempts: number;
    retryPolicy: 'none' | 'timeouts';
}

const key = 'request-policy';
const defaults: RequestPolicy = { maxAttempts: 64, retryPolicy: 'none' };
const maximumLimit = 1000;

function validatePolicy(input: unknown): RequestPolicy {
    const value = input as Partial<RequestPolicy> | null;
    if (!value || typeof value.maxAttempts !== 'number' || !Number.isInteger(value.maxAttempts) ||
        value.maxAttempts < 1 || value.maxAttempts > maximumLimit ||
        (value.retryPolicy !== 'none' && value.retryPolicy !== 'timeouts') || Object.keys(value).length !== 2)
        throw new PluginRouteConflict(`Set a whole-number request limit from 1 to ${maximumLimit} and choose a retry policy.`);
    return { maxAttempts: value.maxAttempts, retryPolicy: value.retryPolicy };
}

function savedPolicy(context: { storage: Pick<PluginContext['storage'], 'read'> }) {
    const saved = context.storage.read(key);
    if (saved === undefined) return defaults;
    try { return validatePolicy(saved); }
    catch {
        throw new PluginRouteConflict('AI Screen Analysis: Invalid configuration in plugins/ai-screen-analysis/request-policy.json. Restore a known-good copy from backup.');
    }
}

export function requestPreview(context: { storage: Pick<PluginContext['storage'], 'read'> }, selectedFrames: number) {
    const policy = savedPolicy(context);
    const maxRetriesPerImage = policy.retryPolicy === 'timeouts' ? 2 : 0;
    return {
        ...policy, selectedFrames, maxRetriesPerImage,
        maximumRequests: Math.min(policy.maxAttempts, selectedFrames * (1 + maxRetriesPerImage)),
    };
}

export type RequestPreview = ReturnType<typeof requestPreview>;
export const requestPolicyRoutes: readonly PluginRoute[] = [
    { path: key, scope: 'settings', method: 'GET', handle: context => {
        const { maxAttempts, retryPolicy } = requestPreview(context, 0);
        return { maxAttempts, retryPolicy, maximumLimit };
    } },
    { path: key, scope: 'settings', method: 'PUT', handle: (context, input) => {
        const policy = validatePolicy(input);
        savedPolicy(context);
        context.storage.write(key, policy);
        return { ...policy, maximumLimit };
    } },
];

export interface AnalysisStatistics {
    selectedFrames: number;
    uniqueImages: number;
    cacheHits: number;
    checkpointHits: number;
    attempts: number;
    retries: number;
    succeeded: number;
    failed: number;
    unknown: number;
    pending: number;
}

export function presentStatistics(saved: AnalysisStatistics | undefined, running: boolean) {
    return saved && !running && saved.pending
        ? { ...saved, pending: 0, unknown: saved.unknown + saved.pending }
        : saved;
}

export function createRequestBudget(preview: RequestPreview, persist: (statistics: AnalysisStatistics) => void) {
    const statistics: AnalysisStatistics = {
        selectedFrames: preview.selectedFrames, uniqueImages: 0, cacheHits: 0, checkpointHits: 0,
        attempts: 0, retries: 0, succeeded: 0, failed: 0, unknown: 0, pending: 0,
    };
    const limitReached = () => new PluginRouteConflict(
        `Network attempt limit reached (${preview.maxAttempts}). Saved frames are kept. Select Continue to start another operation.`);
    return {
        statistics,
        async request<T>(invoke: (beforeRequest: () => void) => Promise<string>, parse: (text: string) => T, signal: AbortSignal): Promise<T> {
            for (let retry = 0; ; retry++) {
                signal.throwIfAborted();
                if (statistics.attempts >= preview.maxAttempts) throw limitReached();
                let started = false;
                let result: T;
                try {
                    const response = await invoke(() => {
                        const next = {
                            ...statistics, attempts: statistics.attempts + 1,
                            retries: statistics.retries + Number(retry > 0), pending: 1,
                        };
                        // A request with no saved outcome is uncertain after a restart.
                        persist(next);
                        Object.assign(statistics, next);
                        started = true;
                    });
                    result = parse(response);
                } catch (error) {
                    if (!started) throw error;
                    statistics.pending = 0;
                    const uncertain = signal.aborted || (error instanceof ImageRequestError && error.outcome === 'unknown');
                    if (uncertain) statistics.unknown++;
                    else statistics.failed++;
                    if (signal.aborted) throw error;
                    if (error instanceof ImageRequestError) {
                        if (error.isTimeout && retry < preview.maxRetriesPerImage) continue;
                        const retryNote = retry === 0
                            ? ' No automatic retry was made.'
                            : error.isTimeout ? ' The retry allowance for this image was used.' : ' No further automatic retry was made.';
                        throw new PluginRouteConflict(error.message + retryNote +
                            (uncertain ? ' The provider may have processed the request. Billing is unknown.' : ''));
                    }
                    throw error;
                }
                statistics.pending = 0;
                if (started) statistics.succeeded++;
                return result;
            }
        },
    };
}
