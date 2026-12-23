import { setTimeout } from 'node:timers/promises';
import { ImageRequestError, PluginRouteConflict, type PluginContext, type PluginRoute } from '../../plugin-sdk';

interface RequestPolicy {
    maxAttempts: number;
    automaticLimit?: true;
    retryPolicy: 'none' | 'rate-limits' | 'timeouts' | 'rate-limits-and-timeouts' | 'transient-errors';
}

const key = 'request-policy';
const defaults: RequestPolicy = { maxAttempts: 64, automaticLimit: true, retryPolicy: 'transient-errors' };
const maximumLimit = 1000;
const transientRetryDelayMs = 60_000;

export class InvalidImageAnalysisResponse extends PluginRouteConflict {}

function validatePolicy(input: unknown): RequestPolicy {
    const value = input as Partial<RequestPolicy> | null;
    if (!value || typeof value.maxAttempts !== 'number' || !Number.isInteger(value.maxAttempts) ||
        value.maxAttempts < 1 || value.maxAttempts > maximumLimit ||
        (value.automaticLimit !== undefined && value.automaticLimit !== true) ||
        (value.retryPolicy !== 'none' && value.retryPolicy !== 'rate-limits' &&
            value.retryPolicy !== 'timeouts' && value.retryPolicy !== 'rate-limits-and-timeouts' &&
            value.retryPolicy !== 'transient-errors') ||
        Object.keys(value).length !== (value.automaticLimit ? 3 : 2))
        throw new PluginRouteConflict(`Set a whole-number request limit from 1 to ${maximumLimit} and choose a retry policy.`);
    return { maxAttempts: value.maxAttempts, retryPolicy: value.retryPolicy,
        ...(value.automaticLimit && { automaticLimit: true }) };
}

export function savedRequestPolicy(context: { storage: Pick<PluginContext['storage'], 'read'> }) {
    const saved = context.storage.read(key);
    if (saved === undefined) return defaults;
    try { return validatePolicy(saved); }
    catch {
        throw new PluginRouteConflict('AI Screen Analysis: Invalid configuration in plugins/ai-screen-analysis/request-policy.json. Restore a known-good copy from backup.');
    }
}

export function requestPreview(context: { storage: Pick<PluginContext['storage'], 'read'> }, selectedFrames: number) {
    const policy = savedRequestPolicy(context);
    const maxRetriesPerImage = policy.retryPolicy === 'none' ? 0 : 2;
    const frameBudget = selectedFrames * (1 + maxRetriesPerImage);
    return {
        ...policy, maxAttempts: policy.automaticLimit ? frameBudget : policy.maxAttempts, selectedFrames, maxRetriesPerImage,
        maximumRequests: policy.automaticLimit ? frameBudget : Math.min(policy.maxAttempts, frameBudget),
    };
}

export type RequestPreview = ReturnType<typeof requestPreview>;
export const requestPolicyRoutes: readonly PluginRoute[] = [
    { path: key, scope: 'settings', method: 'GET', handle: context => ({ ...savedRequestPolicy(context), maximumLimit }) },
    { path: key, scope: 'settings', method: 'PUT', handle: (context, input) => {
        const policy = validatePolicy(input);
        savedRequestPolicy(context);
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

function canRetry(error: ImageRequestError | InvalidImageAnalysisResponse, policy: RequestPolicy['retryPolicy']) {
    if (error instanceof InvalidImageAnalysisResponse) return policy === 'transient-errors';
    const rateLimited = error.status === 429 && error.outcome === 'failed';
    if (policy === 'transient-errors') {
        return error.isTimeout || rateLimited || error.status === 500 || error.status === 502 || error.status === 503 ||
            (error.status === undefined && error.outcome === 'unknown');
    }
    if (error.isTimeout) return policy === 'timeouts' || policy === 'rate-limits-and-timeouts';
    return rateLimited && (policy === 'rate-limits' || policy === 'rate-limits-and-timeouts');
}

export function createRequestBudget(preview: RequestPreview, persist: (statistics: AnalysisStatistics) => void, stopping?: AbortSignal) {
    const statistics: AnalysisStatistics = {
        selectedFrames: preview.selectedFrames, uniqueImages: 0, cacheHits: 0, checkpointHits: 0,
        attempts: 0, retries: 0, succeeded: 0, failed: 0, unknown: 0, pending: 0,
    };
    const limitReached = () => new PluginRouteConflict(
        `Network attempt limit reached (${preview.maxAttempts}). Saved frames are kept. Select Continue to start another operation.`);
    let retryAt: number | undefined;
    return {
        statistics,
        get retryAt() { return retryAt; },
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
                    if (error instanceof ImageRequestError || error instanceof InvalidImageAnalysisResponse) {
                        const retryable = canRetry(error, preview.retryPolicy);
                        if (retryable && retry < preview.maxRetriesPerImage) {
                            if (statistics.attempts >= preview.maxAttempts) throw limitReached();
                            const retrySignal = stopping ? AbortSignal.any([signal, stopping]) : signal;
                            retrySignal.throwIfAborted();
                            const delay = preview.retryPolicy === 'transient-errors' ? transientRetryDelayMs :
                                error instanceof ImageRequestError && error.status === 429 ? 1000 * (retry + 1) : 0;
                            if (delay) {
                                persist(statistics);
                                retryAt = Date.now() + delay;
                                try { await setTimeout(delay, undefined, { signal: retrySignal }); }
                                finally { retryAt = undefined; }
                                retrySignal.throwIfAborted();
                            }
                            continue;
                        }
                        const retryNote = retry === 0
                            ? ' No automatic retry was made.'
                            : retryable ? ' The retry allowance for this image was used.' : ' No further automatic retry was made.';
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
