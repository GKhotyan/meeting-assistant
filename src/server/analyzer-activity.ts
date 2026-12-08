import { AppError } from '../core/meetings/types';
import type { ExternalActivity } from '../core/recording/cleanup';

export function analyzerActivity(origin?: string, transport: typeof fetch = fetch): ExternalActivity | undefined {
    if (!origin) return;
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/')
        throw Error('STORAGE_ANALYZER_ORIGIN must be an HTTP(S) origin.');
    return async () => {
        const signal = AbortSignal.timeout(3000);
        const read = async (path: string) => {
            const response = await transport(new URL(path, url), { signal, redirect: 'error' });
            if (!response.ok) throw Error();
            return await response.json();
        };
        try {
            const [automation, ...jobs] = await Promise.all([
                read('/api/automation'), read('/api/jobs'), read('/api/audio/jobs'),
            ]);
            if (!Array.isArray(automation?.runs)) throw Error();
            const active = new Set<string>();
            for (const run of automation.runs) {
                if (typeof run?.state !== 'string' || typeof run?.recordingId !== 'string') throw Error();
                if (!['succeeded', 'cancelled', 'skipped'].includes(run.state)) active.add(run.recordingId);
            }
            for (const job of jobs) {
                if (job?.activeJob === null) continue;
                if (typeof job?.activeJob?.recordingId !== 'string') throw Error();
                active.add(job.activeJob.recordingId);
            }
            return active;
        } catch {
            throw new AppError(503, 'Meeting Analyzer activity could not be checked. Try again when Analyzer is reachable.');
        }
    };
}
