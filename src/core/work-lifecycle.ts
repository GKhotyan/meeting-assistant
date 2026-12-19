import { addAbortListener } from 'node:events';
import { AppError } from './meetings/types';

/** One admission gate per server. Finishing an admitted job includes publishing its result. */
export class WorkLifecycle {
    private readonly stop = new AbortController();
    private readonly abort = new AbortController();
    readonly stopping = this.stop.signal;
    readonly cancellation = this.abort.signal;
    private pending = 0;
    private resolveIdle?: () => void;

    assertOpen() {
        if (this.stopping.aborted) throw new AppError(503, 'The server is shutting down.');
    }

    activity(started: boolean) {
        this.pending += started ? 1 : -1;
        if (!this.pending) this.resolveIdle?.();
    }

    track<T>(operation: Promise<T>): Promise<T> {
        this.activity(true);
        return operation.finally(() => this.activity(false));
    }

    /** Called once after closing all sources of new jobs. */
    drain() {
        this.stop.abort();
        return new Promise<void>(resolve => {
            if (this.pending) this.resolveIdle = resolve;
            else resolve();
        });
    }

    cancel() { this.abort.abort(); }
}

/** Ignore late results even if a transport ignores its AbortSignal. */
export async function untilCancelled<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
            listener = addAbortListener(signal, () => reject(signal.reason));
        })]);
    } finally {
        listener?.[Symbol.dispose]();
    }
}
