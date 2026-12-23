import { createHash, randomUUID } from 'node:crypto';
import { PluginRouteConflict, type PluginContext, type PluginRoute, type ReadyScreenshot } from '../../plugin-sdk';
import { createRequestBudget, presentStatistics, requestPreview, type AnalysisStatistics, type RequestPreview } from './request-policy';
import { configuredAutomationModel, configuredRunModel, meetingModels } from './model-settings';

interface SavedRun<Result> {
    status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
    result?: Result;
    error?: string;
    statistics?: AnalysisStatistics;
    checkpoint?: { id: string; modelFingerprint: string };
}

export interface RunCheckpoint {
    id: string;
    key: string;
    storage: PluginContext['storage'];
}

interface Job {
    meetingId: string;
    abort: AbortController;
    progress: { processed: number; total: number };
    budget: ReturnType<typeof createRequestBudget>;
    done: Promise<string | undefined>;
}

type ResolvedModel = ReturnType<typeof configuredRunModel>;
type Analyzer = ResolvedModel['model'];
type ReviewedPreview = RequestPreview & { selection?: string };
export const scenarioStorageKey = (scenario: string, meetingId: string) =>
    scenario + '-' + createHash('sha256').update(meetingId).digest('hex');
export const skipStorageKey = (key: string) => key + '-summary-skip';
const meetingFinished = (context: PluginContext, meetingId: string) => {
    const status = context.meetings.get(meetingId)?.status;
    return status === 'completed' || status === 'failed' || status === 'interrupted';
};
function resumableCheckpoint(state: SavedRun<unknown> | undefined, modelFingerprint: string | undefined) {
    if (state?.status !== 'completed' && modelFingerprint && state?.checkpoint?.modelFingerprint === modelFingerprint)
        return state.checkpoint;
}

/** Mounts the same launch, progress, persistence and cancellation workflow for each scenario. */
export function createScenario<Result>(id: string,
    analyze: (frames: readonly ReadyScreenshot[], model: Analyzer, signal: AbortSignal, processed: () => void,
        checkpoint: RunCheckpoint, budget: ReturnType<typeof createRequestBudget>) => Promise<Result>,
    onActivity?: (id: string, busy: boolean) => void,
    present?: (context: PluginContext, meetingId: string, result: Result) => Result,
    readPartial?: (checkpoint: RunCheckpoint) => unknown,
): {
    routes: PluginRoute[];
    automate(context: PluginContext, meetingId: string, signal: AbortSignal): Promise<void>;
    hasResult(context: PluginContext, meetingId: string): boolean;
    savedResult(context: PluginContext, meetingId: string): Result | undefined;
    savedCheckpoint(context: PluginContext, meetingId: string): RunCheckpoint | undefined;
    stop(): Promise<void>;
} {
    let active: Job | undefined;
    const key = (meetingId: string) => scenarioStorageKey(id, meetingId);
    function savedRun(context: PluginContext, meetingId: string) {
        const state = context.storage.read(key(meetingId)) as SavedRun<Result> | undefined;
        if (state !== undefined && (!state || !['running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(state.status)))
            throw Error('Invalid saved analysis state');
        const checkpoint = state?.checkpoint;
        if (checkpoint !== undefined && (!checkpoint || typeof checkpoint.id !== 'string' || !checkpoint.id ||
            typeof checkpoint.modelFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint.modelFingerprint)))
            throw Error('Invalid saved analysis checkpoint');
        return state;
    }

    function presentResult(context: PluginContext, meetingId: string, result?: Result) {
        return result !== undefined && present ? present(context, meetingId, result) : result;
    }

    function checkpointFor(context: PluginContext, meetingId: string, state?: SavedRun<Result>): RunCheckpoint | undefined {
        if (state?.checkpoint) return { id: state.checkpoint.id, key: key(meetingId), storage: context.storage };
    }

    function formVersion(meetingId: string, frames: readonly ReadyScreenshot[], preview: ReviewedPreview,
        modelFingerprint?: string, state?: SavedRun<Result>) {
        return createHash('sha256').update(JSON.stringify([
            id, meetingId, modelFingerprint, frames.map(frame => [frame.id, frame.name]), preview, state?.checkpoint, state?.result,
        ])).digest('hex');
    }

    function status(context: PluginContext, meetingId: string) {
        const state = savedRun(context, meetingId);
        const running = active?.meetingId === meetingId ? active : undefined;
        let runStatus: SavedRun<Result>['status'] | 'idle' | 'busy' | 'interrupted' = running ? 'running' : state?.status ?? 'idle';
        if (!running && runStatus === 'running') runStatus = 'interrupted';
        if (!running && active) runStatus = 'busy';
        const { modelFingerprint, ...models } = meetingModels(context);
        const frames = context.screenshots?.list(meetingId) ?? [];
        const screenshotCount = frames.length;
        const checkpoint = checkpointFor(context, meetingId, state);
        const preview = { ...requestPreview(context, screenshotCount), selection: models.configuredModel?.selection };
        return {
            ...models, screenshotCount,
            requestPreview: preview, formVersion: formVersion(meetingId, frames, preview, modelFingerprint, state),
            statistics: presentStatistics(running?.budget.statistics ?? state?.statistics, Boolean(running)),
            recordingInProgress: !meetingFinished(context, meetingId),
            status: runStatus, progress: running?.progress, retryAt: running?.budget.retryAt,
            canContinue: !running && Boolean(resumableCheckpoint(state, modelFingerprint)),
            canPreviewPartial: Boolean(checkpoint && screenshotCount),
            partialResult: checkpoint && readPartial?.(checkpoint),
            summarySkipped: context.storage.read(skipStorageKey(key(meetingId))) === true,
            result: presentResult(context, meetingId, state?.result), error: state?.error,
        };
    }

    function launch(context: PluginContext, meetingId: string, signal: AbortSignal, resolveModel: () => ResolvedModel, automatic = false, confirmed?: Partial<ReviewedPreview>, submitted?: unknown) {
        signal.throwIfAborted();
        if (active) throw new PluginRouteConflict('An AI screen analysis is already running.');
        if (!meetingFinished(context, meetingId))
            throw new PluginRouteConflict('Wait for the meeting recording to finish.');
        const frames = context.screenshots?.list(meetingId) ?? [];
        if (!frames.length) throw new PluginRouteConflict('This recording has no ready screenshots.');
        const { model, modelFingerprint, selection } = resolveModel();

        const saved = savedRun(context, meetingId);
        if (automatic && saved && saved.status !== 'completed')
            throw new PluginRouteConflict('A previous screen analysis needs attention. Open AI Screen Analysis and select Continue.');
        const preview = { ...requestPreview(context, frames.length), selection };
        if (!automatic && (submitted !== formVersion(meetingId, frames, preview, modelFingerprint, saved) ||
            !confirmed || confirmed.selection !== preview.selection || confirmed.selectedFrames !== preview.selectedFrames ||
            confirmed.maxAttempts !== preview.maxAttempts || confirmed.retryPolicy !== preview.retryPolicy ||
            confirmed.maxRetriesPerImage !== preview.maxRetriesPerImage || confirmed.maximumRequests !== preview.maximumRequests))
            throw new PluginRouteConflict('The screenshots or request policy changed, or the model selection is stale. Refresh status to review the destination and request limit.');
        const previous = saved?.result;
        const checkpoint = resumableCheckpoint(saved, modelFingerprint) ?? { id: randomUUID(), modelFingerprint };
        const save = (state: SavedRun<Result>) => context.storage.write(key(meetingId), state);
        const saveRunning = (statistics: AnalysisStatistics) => {
            try { save({ status: 'running', result: previous, checkpoint, statistics }); }
            catch { throw new PluginRouteConflict('Could not save request progress. Check storage before continuing.'); }
        };
        const budget = createRequestBudget(preview, saveRunning, context.stopping);
        // No paid request can start before its attempt has been recorded.
        saveRunning(budget.statistics);
        const abort = new AbortController();
        const jobSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(3600000), ...(automatic ? [signal] : [])]);
        const progress = { processed: 0, total: frames.length };
        const done = Promise.resolve().then(async () => {
            const result = await analyze(frames, model, jobSignal, () => { progress.processed++; }, {
                id: checkpoint.id, key: key(meetingId), storage: context.storage,
            }, budget);
            jobSignal.throwIfAborted();
            save({ status: 'completed', result, statistics: budget.statistics });
            return undefined;
        }).catch(error => {
            const cancelled = abort.signal.aborted || (automatic && signal.aborted);
            const message = error instanceof PluginRouteConflict ? error.message :
                'AI screen analysis could not finish. Check the image model and connection.';
            try {
                if (context.stopping?.aborted) save({ status: 'interrupted', result: previous, checkpoint, statistics: budget.statistics });
                else if (cancelled) save({ status: 'cancelled', result: previous, checkpoint, statistics: budget.statistics });
                else save({ status: 'failed', result: previous, error: message, checkpoint, statistics: budget.statistics });
            } catch {
                // Leave the interrupted marker and last result intact if storage is unavailable.
                context.log('operation-failed');
            }
            return cancelled ? 'AI screen analysis was cancelled.' : message;
        }).finally(() => {
            active = undefined;
            onActivity?.(meetingId, false);
        });
        active = { meetingId, abort, progress, done, budget };
        onActivity?.(meetingId, true);
        return done;
    }

    return {
        async automate(context, meetingId, signal) {
            const error = await launch(context, meetingId, signal, () => configuredAutomationModel(context), true);
            if (error) throw new PluginRouteConflict(error);
        },
        hasResult: (context, meetingId) => savedRun(context, meetingId)?.result !== undefined,
        savedResult: (context, meetingId) => presentResult(context, meetingId, savedRun(context, meetingId)?.result),
        savedCheckpoint(context, meetingId) {
            return checkpointFor(context, meetingId, savedRun(context, meetingId));
        },
        routes: [
            { path: id, handle: status },
            { path: id + '-run', method: 'POST', acceptsInput: true, handle(context, meetingId, signal, input) {
                const { preview, formVersion, ...choice } = (input ?? {}) as { preview?: Partial<ReviewedPreview>; formVersion?: unknown };
                void launch(context, meetingId, signal, () => configuredRunModel(context, choice), false, preview, formVersion);
                return status(context, meetingId);
            } },
            { path: id + '-cancel', method: 'POST', handle(context, meetingId) {
                if (active?.meetingId === meetingId) active.abort.abort();
                return status(context, meetingId);
            } },
            { path: id + '-skip', method: 'POST', handle(context, meetingId) {
                if (!meetingFinished(context, meetingId) || !context.screenshots?.list(meetingId).length)
                    throw new PluginRouteConflict('Skip is available for finished recordings with screenshots.');
                const skipKey = skipStorageKey(key(meetingId));
                const saved = context.storage.read(skipKey);
                if (saved !== undefined && saved !== true)
                    throw new PluginRouteConflict('Could not read the saved screen analysis choice.');
                if (!saved) context.storage.write(skipKey, true);
                return status(context, meetingId);
            } },
        ],
        async stop() {
            active?.abort.abort();
            await active?.done;
        },
    };
}
