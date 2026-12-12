import { createHash, randomUUID } from 'node:crypto';
import { PluginRouteConflict, type PluginContext, type PluginRoute, type ReadyScreenshot } from '../../plugin-sdk';
import { configuredAutomationModel, configuredRunModel, meetingModels } from './model-settings';

interface SavedRun<Result> {
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    result?: Result;
    error?: string;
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
    done: Promise<string | undefined>;
}

type ResolvedModel = ReturnType<typeof configuredRunModel>;
type Analyzer = ResolvedModel['model'];
export const scenarioStorageKey = (scenario: string, meetingId: string) =>
    scenario + '-' + createHash('sha256').update(meetingId).digest('hex');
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
        checkpoint: RunCheckpoint) => Promise<Result>,
    onActivity?: (id: string, busy: boolean) => void,
    present?: (context: PluginContext, meetingId: string, result: Result) => Result,
): {
    routes: PluginRoute[];
    automate(context: PluginContext, meetingId: string, signal: AbortSignal): Promise<void>;
    hasResult(context: PluginContext, meetingId: string): boolean;
    savedResult(context: PluginContext, meetingId: string): Result | undefined;
    stop(): Promise<void>;
} {
    let active: Job | undefined;
    const key = (meetingId: string) => scenarioStorageKey(id, meetingId);
    function savedRun(context: PluginContext, meetingId: string) {
        const state = context.storage.read(key(meetingId)) as SavedRun<Result> | undefined;
        if (state !== undefined && (!state || !['running', 'completed', 'failed', 'cancelled'].includes(state.status)))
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

    function status(context: PluginContext, meetingId: string) {
        const state = savedRun(context, meetingId);
        const running = active?.meetingId === meetingId ? active : undefined;
        let runStatus: SavedRun<Result>['status'] | 'idle' | 'busy' | 'interrupted' = running ? 'running' : state?.status ?? 'idle';
        if (!running && runStatus === 'running') runStatus = 'interrupted';
        if (!running && active) runStatus = 'busy';
        const { modelFingerprint, ...models } = meetingModels(context);
        return {
            ...models,
            screenshotCount: context.screenshots?.list(meetingId).length ?? 0,
            recordingInProgress: !meetingFinished(context, meetingId),
            status: runStatus, progress: running?.progress,
            canContinue: !running && Boolean(resumableCheckpoint(state, modelFingerprint)),
            result: presentResult(context, meetingId, state?.result), error: state?.error,
        };
    }

    function launch(context: PluginContext, meetingId: string, signal: AbortSignal, resolveModel: () => ResolvedModel, automatic = false) {
        signal.throwIfAborted();
        if (active) throw new PluginRouteConflict('An AI screen analysis is already running.');
        if (!meetingFinished(context, meetingId))
            throw new PluginRouteConflict('Wait for the meeting recording to finish.');
        const frames = context.screenshots?.list(meetingId) ?? [];
        if (!frames.length) throw new PluginRouteConflict('This recording has no ready screenshots.');
        const { model, modelFingerprint } = resolveModel();

        const saved = savedRun(context, meetingId);
        const previous = saved?.result;
        const checkpoint = resumableCheckpoint(saved, modelFingerprint) ?? { id: randomUUID(), modelFingerprint };
        const save = (state: SavedRun<Result>) => context.storage.write(key(meetingId), state);
        // A restart must never replay a job that may have consumed tokens.
        save({ status: 'running', result: previous, checkpoint });
        const abort = new AbortController();
        const jobSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(3600000), ...(automatic ? [signal] : [])]);
        const progress = { processed: 0, total: frames.length };
        const done = Promise.resolve().then(async () => {
            const result = await analyze(frames, model, jobSignal, () => { progress.processed++; }, {
                id: checkpoint.id, key: key(meetingId), storage: context.storage,
            });
            jobSignal.throwIfAborted();
            save({ status: 'completed', result });
            return undefined;
        }).catch(error => {
            const cancelled = abort.signal.aborted || (automatic && signal.aborted);
            const message = error instanceof PluginRouteConflict ? error.message :
                'AI screen analysis could not finish. Check the image model and connection.';
            try {
                if (cancelled) save({ status: 'cancelled', result: previous, checkpoint });
                else save({ status: 'failed', result: previous, error: message, checkpoint });
            } catch {
                // Leave the interrupted marker and last result intact if storage is unavailable.
                context.log('operation-failed');
            }
            return cancelled ? 'AI screen analysis was cancelled.' : message;
        }).finally(() => {
            active = undefined;
            onActivity?.(meetingId, false);
        });
        active = { meetingId, abort, progress, done };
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
        routes: [
            { path: id, handle: status },
            { path: id + '-run', method: 'POST', acceptsInput: true, handle(context, meetingId, signal, input) {
                void launch(context, meetingId, signal, () => configuredRunModel(context, input));
                return status(context, meetingId);
            } },
            { path: id + '-cancel', method: 'POST', handle(context, meetingId) {
                if (active?.meetingId === meetingId) active.abort.abort();
                return status(context, meetingId);
            } },
        ],
        async stop() {
            active?.abort.abort();
            await active?.done;
        },
    };
}
