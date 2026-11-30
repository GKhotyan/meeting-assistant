/** Cooperative deadline: cannot preempt synchronous or CPU-bound JavaScript. */
export async function bounded<T>(operation: (signal: AbortSignal) => Promise<T> | T, timeout: number): Promise<T> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([Promise.resolve().then(() => operation(abort.signal)), new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(Error('Plugin deadline exceeded')); }, timeout); })]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
        abort.abort();
    }
}
