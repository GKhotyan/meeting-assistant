import type { TranscriptFile, TranscriptVersion } from './issue-insights-transcript';
import { isBuiltin } from 'node:module';
import { Worker } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import type { WorkLifecycle } from '../core/work-lifecycle';
import type {
    Access, Batch, Command, Context, Current, ErrorCode, Input, InsightsStore, IssueMatch, Operation, Output, Page,
    Reply, Request, Response, Source
} from '../infrastructure/storage/issue-insights/contracts';
import type { Options } from '../infrastructure/storage/issue-insights/database';
import { codeOf, ensure } from '../infrastructure/storage/issue-insights/errors';
import { bytes, freshness, validateCommand } from '../infrastructure/storage/issue-insights/validation';

type Phase = 'start' | 'commit' | 'return';
export interface InsightsHost {
    /** Check the full ticket and active binding. Bump generation on any membership, source or rights change. */
    authorize(access: Access, phase: Phase): { generation: string; issueIds: readonly string[]; pageRevision?: number; issueKeys?: ReadonlyMap<string, string> } | null;
    /** Point lookup only. Null closes access, unverified is safe for explicitly requested archive reads. */
    lookup(access: Access, mid: string): Current;
    source(access: Access, mid: string, expected: Current): Source;
    /** On cold pages only, validate changed transcripts off the main thread. */
    planPage?(access: Access, mids: string[]): {
        scan: TranscriptFile[]; checked: Map<string, Current>;
        accept(versions: (TranscriptVersion | null)[]): void;
    };
    analysisWrite?(access: Access, mid: string, run: string): { ids: string[]; input: Input } | undefined;
    hasSpace(): boolean;
    now?(): number;
    work?: Pick<WorkLifecycle, 'stopping' | 'cancellation' | 'activity'>;
}
type Config = Options & {
    host: InsightsHost; readOnly?: boolean; terminate?: AbortSignal;
    onClosed?(store: InsightsStore): void;
};
type Result = { ok: false; code: ErrorCode } | { ok: true; value: Output | Page<IssueMatch> };
type Job = {
    command: Command; signal?: AbortSignal; resolve: (result: Result) => void; generation?: string;
    id: number; context?: Context; admitted?: boolean; failure?: ErrorCode
};

function page(host: InsightsHost, c: Command, data: Batch, checked = new Map<string, Current>()): Page<IssueMatch> {
    ensure(c.op === 'getIssueHistory' || c.op === 'getIssueInsightMatches' || c.op === 'getIssueMeetings' || c.op === 'getIssuesByMeeting');
    const { access } = c.p;
    const items: IssueMatch[] = [];
    for (const { item, meta, pending } of data.candidates) {
        if (!checked.has(item.mid)) checked.set(item.mid, host.lookup(access, item.mid));
        const current = checked.get(item.mid);
        if (!current) continue;
        if (current !== 'unverified' && current.createdMs !== undefined && item.createdMs !== current.createdMs) continue;
        const fresh = freshness(meta, current, pending);
        if (fresh.state === 'current' || (c.op === 'getIssueHistory' && c.p.includeStale)) items.push({ ...item, fresh });
    }
    return {
        items, next: data.next, coverage: {
            completeness: 'unknown', checkedMs: access.checkedMs,
            eligibleMeetings: null, processedMeetings: null
        }
    };
}

/** Internal host port. No SQL, worker handles or administrative actions cross the plugin boundary. */
export function openInsightsStore(config: Config): Reply<InsightsStore> {
    const { host, readOnly, terminate, onClosed, ...options } = config;
    if (readOnly) return Promise.resolve({ ok: false, code: 'read-only' });
    if (host.work?.stopping.aborted || terminate?.aborted) return Promise.resolve({ ok: false, code: 'stopping' });
    // The worker has an explicit execArgv. Respect a disabled driver in the parent as well.
    if (!isBuiltin('node:sqlite')) return Promise.resolve({ ok: false, code: 'unsupported' });
    return new Promise(resolve => {
        let worker: Worker;
        try {
            const entry = require.resolve('./issue-insights-worker');
            worker = new Worker(entry, { workerData: options, execArgv: entry.endsWith('.ts') ? ['--require', 'tsx/cjs'] : [] });
        } catch { return resolve({ ok: false, code: 'unsupported' }); }
        let ready = false, stopping = false, sequence = 0;
        let active: Job | undefined;
        let scanning: { batch: Batch; accept(versions: (TranscriptVersion | null)[]): void } | undefined;
        const queue: Job[] = [];
        let closed!: () => void;
        const done = new Promise<void>(r => { closed = r; });

        function stopQueue() {
            stopping = true;
            for (const job of queue.splice(0)) job.resolve({ ok: false, code: 'stopping' });
        }
        function close() {
            if (!stopping) {
                stopQueue();
                if (!active) worker.postMessage('close');
            }
            return done;
        }
        function kill() {
            stopQueue();
            void worker.terminate();
        }
        function guard(job: Job, phase: Phase) {
            const { p } = job.command;
            if (!('access' in p)) {
                ensure(!job.signal?.aborted, 'cancelled');
                return;
            }
            const grant = host.authorize(p.access, phase);
            ensure(grant && (!('issueId' in p) || grant.issueIds.includes(p.issueId)), 'denied');
            if ('issueIds' in p) ensure(p.issueIds.every(id => grant.issueKeys?.has(id)), 'denied');
            if (job.generation === undefined) job.generation = grant.generation;
            ensure(grant.generation === job.generation, 'stale');
            const current = 'mid' in p ? host.lookup(p.access, p.mid) : undefined;
            if (current && current !== 'unverified' && current.createdMs !== undefined && 'createdMs' in p)
                ensure(current.createdMs === p.createdMs, 'stale');
            if ('mid' in p) ensure(current, 'denied');
            let writeIds: string[] | undefined;
            if ('input' in p && current && current !== 'unverified' && p.input.profile.extractor.startsWith('issue-llm-')) {
                const write = host.analysisWrite?.(p.access, p.mid, p.run);
                ensure(write && isDeepStrictEqual(write.input, p.input), 'denied');
                writeIds = write.ids;
                current.profile = write.input.profile;
            }
            if (job.context) ensure(isDeepStrictEqual(job.context.current, current), 'stale');
            ensure(!job.signal?.aborted, 'cancelled');
            return { grant, current, writeIds };
        }
        // Only finalize a known run. In particular a revoked response after an acknowledged
        // BEGIN must not leave the meeting busy until the next process restart.
        function abandon(job: Job, code: ErrorCode) {
            const { command, generation, id } = job;
            if (generation === undefined || (command.op !== 'saveMeetingResult' && command.op !== 'beginAttempt'))
                return false;
            const { mid, run, access } = command.p;
            job.command = {
                op: 'finishUnsuccessful', p: {
                    scope: access.scope, mid, run,
                    status: code === 'cancelled' ? 'cancelled' : 'failed',
                    error: code === 'space' || code === 'denied' || code === 'stale' ? code : null
                }
            };
            job.failure = code;
            job.signal = undefined;
            job.admitted = false;
            worker.postMessage({ id, command: job.command, context: { generation, issueIds: [], now: Date.now() } } satisfies Request);
            return true;
        }
        function dispatch() {
            if (active || !ready || stopping) return;
            while ((active = queue.shift())) {
                try {
                    const { command, id } = active;
                    const auth = guard(active, 'start');
                    if (['beginAttempt', 'saveManualCorrection', 'saveMeetingResult', 'backup', 'rebuildIndex'].includes(command.op))
                        ensure(host.hasSpace(), 'space');
                    const needsIds = ['getMeetingResult', 'saveMeetingResult', 'saveManualCorrection', 'getIssuesByMeeting'].includes(command.op);
                    const context: Context = {
                        generation: auth?.grant.pageRevision === undefined ? active.generation ?? '' :
                            active.generation + '/' + auth.grant.pageRevision, current: auth?.current,
                        issueIds: needsIds && auth ? [...auth.grant.issueIds] : [], now: host.now?.() ?? Date.now()
                    };
                    if ((command.op === 'getMeetingObservations' || command.op === 'getIssueInsightMatches' || 'meetingView' in command.p ||
                        (command.op === 'getProcessingState' && command.p.view)) && auth)
                        context.issueKeys = [...(auth.grant.issueKeys ?? [])];
                    if (auth?.writeIds) context.writeIds = auth.writeIds;
                    if (command.op === 'saveMeetingResult') context.source = host.source(command.p.access, command.p.mid, context.current ?? null);
                    active.context = { ...context, current: structuredClone(context.current), source: undefined, issueIds: [], issueKeys: undefined };
                    worker.postMessage({ id, command, context } satisfies Request);
                    return;
                } catch (e) {
                    const code = codeOf(e);
                    if (active.command.op === 'saveMeetingResult' && abandon(active, code)) return;
                    active.resolve({ ok: false, code });
                }
            }
        }
        function submit<K extends Operation>(op: K, arg: Parameters<InsightsStore[K]>[0]): ReturnType<InsightsStore[K]> {
            const result = new Promise<Result>(finish => {
                if (stopping || (host.work?.stopping.aborted && op !== 'finishUnsuccessful')) return finish({ ok: false, code: 'stopping' });
                if (queue.length >= 32) return finish({ ok: false, code: 'busy' });
                try {
                    const { signal, ...p } = { signal: undefined as AbortSignal | undefined, ...arg };
                    ensure(op === 'finishUnsuccessful' || signal instanceof AbortSignal);
                    ensure(bytes(p) <= 2105344, 'too-large');
                    const command = { op, p: structuredClone(p) } as Command;
                    validateCommand(command);
                    const cancel = host.work && signal ? AbortSignal.any([signal, host.work.cancellation]) : signal;
                    const job: Job = {
                        id: ++sequence, command, signal: cancel, resolve(result) {
                            host.work?.activity(false);
                            finish(result);
                        }
                    };
                    if (active && 'access' in command.p) {
                        const grant = host.authorize(command.p.access, 'start');
                        ensure(grant, 'denied');
                        job.generation = grant.generation;
                    }
                    host.work?.activity(true);
                    queue.push(job);
                    dispatch();
                } catch (e) { finish({ ok: false, code: codeOf(e) === 'io' ? 'invalid' : codeOf(e) }); }
            });
            return result as ReturnType<InsightsStore[K]>;
        }

        const store: InsightsStore = {
            beginAttempt: p => submit('beginAttempt', p),
            finishUnsuccessful: p => submit('finishUnsuccessful', p),
            saveMeetingResult: p => submit('saveMeetingResult', p),
            getMeetingResult: p => submit('getMeetingResult', p),
            getMeetingObservations: p => submit('getMeetingObservations', p),
            getProcessingState: p => submit('getProcessingState', p),
            checkFreshness: p => submit('checkFreshness', p),
            saveManualCorrection: p => submit('saveManualCorrection', p),
            getIssueHistory: p => submit('getIssueHistory', p),
            getIssueInsightMatches: p => submit('getIssueInsightMatches', p),
            getIssueMeetings: p => submit('getIssueMeetings', p),
            getIssuesByMeeting: p => submit('getIssuesByMeeting', p),
            deleteMeetingData: p => submit('deleteMeetingData', p),
            checkIntegrity: p => submit('checkIntegrity', p),
            rebuildIndex: p => submit('rebuildIndex', p),
            backup: p => submit('backup', p),
            close,
        };
        terminate?.addEventListener('abort', kill, { once: true });
        worker.once('error', kill);
        worker.once('messageerror', kill);
        worker.once('exit', () => {
            terminate?.removeEventListener('abort', kill);
            stopQueue();
            if (!ready) resolve({ ok: false, code: 'unsupported' });
            active?.resolve({ ok: false, code: active.admitted ? 'uncertain' : 'io' });
            active = undefined;
            closed();
            if (ready) onClosed?.(store);
        });
        worker.on('message', (r: Response | { type: 'versions'; versions: (TranscriptVersion | null)[] }) => {
            if (r.type === 'ready') {
                ready = true;
                resolve({ ok: true, value: store });
                return;
            }
            if (!active) {
                if (!ready && r.type === 'error') resolve({ ok: false, code: r.code });
                return;
            }
            if (r.type === 'commit') {
                let decision = -1;
                try {
                    ensure(r.id === active.id && !active.admitted, 'denied');
                    guard(active, 'commit');
                    active.admitted = true;
                    decision = 1;
                } catch (e) {
                    const code = codeOf(e);
                    decision = code === 'cancelled' ? -2 : code === 'stale' ? -3 : -1;
                }
                Atomics.store(r.gate, 0, decision);
                Atomics.notify(r.gate, 0);
                return;
            }
            if (r.type === 'error') {
                if (r.code === 'corrupt' || r.code === 'uncertain') stopQueue();
                active.resolve({ ok: false, code: r.code });
            } else {
                try {
                    let checked: Map<string, Current> | undefined;
                    const { command } = active;
                    if (r.type === 'versions') {
                        ensure(scanning, 'io');
                        const { accept, batch } = scanning;
                        scanning = undefined;
                        guard(active, 'return');
                        accept(r.versions);
                        r = { type: 'result', value: batch };
                    } else {
                        guard(active, 'return');
                        if ('candidates' in r.value && 'access' in command.p && host.planPage) {
                            const mids = [...new Set(r.value.candidates.map(c => c.item.mid))];
                            const plan = host.planPage(command.p.access, mids);
                            checked = plan.checked;
                            if (plan.scan.length) {
                                scanning = { batch: r.value, accept: plan.accept };
                                worker.postMessage({ scan: plan.scan });
                                return;
                            }
                        }
                    }
                    const value = 'candidates' in r.value ? page(host, command, r.value, checked) : r.value;
                    active.resolve(active.failure ? { ok: false, code: active.failure } : { ok: true, value });
                } catch (e) {
                    const code = codeOf(e);
                    if (active.command.op === 'beginAttempt' && r.type === 'result' &&
                        'action' in r.value && r.value.action === 'started' && abandon(active, code)) return;
                    active.resolve({ ok: false, code });
                }
            }
            active = undefined;
            if (stopping) worker.postMessage('close');
            else dispatch();
        });
    });
}
