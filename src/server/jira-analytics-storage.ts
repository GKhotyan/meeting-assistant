import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import { ScopedStore } from '../infrastructure/storage/scoped-store';
import { AnalyticsError, type AnalyticsRecords } from '../plugin-sdk';
import { AnalyticsStorage, readBinding, readRestrictions, type Admission, type Identity, type Snapshot, validateIdentity } from '../plugins/jira-analytics/storage';
import type { Query, QueryResult, ReadContext } from '../plugins/jira-analytics/query';
import { defaultRecordingSpace } from '../core/recording/space';
import type { Operation } from './jira-analytics-worker';

function digest(ids: string[]) {
    return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

function records(store: ScopedStore, local: string, namespace: string): AnalyticsRecords {
    function path(record: 'binding' | 'prefs' | 'state') {
        if (!['binding', 'prefs', 'state'].includes(record)) throw new AnalyticsError('namespace-mismatch');
        return ['plugins', 'jira-analytics', record + '-' + (record === 'binding' ? local : namespace) + '.json'];
    }
    return {
        read: key => store.read(path(key)),
        write(key, value) {
            try { store.write(path(key), value, key === 'state' || key === 'binding'); }
            catch { throw new AnalyticsError('write-failed'); }
        },
    };
}

// Only the small identity and restriction records. Never open a worker or read chart data here.
export function linkedIssueRestrictions(store: ScopedStore, identity: Identity, linkedRevision: string) {
    const { maProjectId, connectionId, jiraProjectId } = identity;
    const namespace = digest([maProjectId, connectionId, jiraProjectId]);
    const data = records(store, digest([maProjectId]), namespace);
    const binding = readBinding(maProjectId, () => data.read('binding'));
    const state = readRestrictions(identity, data);
    if (state?.restricted || state?.checking || (!state && store.analyticsSnapshot(namespace).stat()))
        throw new AnalyticsError('restricted');
    const same = binding && binding.site === identity.site && binding.connectionId === connectionId &&
        binding.jiraProjectId === jiraProjectId && binding.linkedRevision === linkedRevision;
    return { scopeRev: same ? binding.scopeRevision : linkedRevision, denied: state?.denied ?? [],
        available: same ? state?.revision : undefined };
}

let busy = false;
type Publication = { revision: string; durable: boolean };

/** One instance per app. Created by the host, never handed to a plugin. */
export class AnalyticsHost {
    private worker?: Worker;
    private idle?: NodeJS.Timeout;
    private stopping = new AbortController();
    private store: ScopedStore;
    private active?: Promise<unknown>;
    private publication?: Promise<Publication>;

    constructor(private root: string, private reserve = defaultRecordingSpace.minimumFreeBytes +
        defaultRecordingSpace.finalizationReserveBytes) {
        this.store = new ScopedStore(root);
    }

    private start() {
        clearTimeout(this.idle);
        if (this.worker) return this.worker;
        const entry = require.resolve('./jira-analytics-worker');
        const workerData = { root: this.root, reserve: this.reserve };
        const worker = new Worker(entry, { workerData,
            execArgv: entry.endsWith('.ts') ? ['--require', 'tsx/cjs'] : [] });
        worker.once('exit', () => { if (this.worker === worker) this.worker = undefined; });
        this.worker = worker;
        return worker;
    }

    async shutdown() {
        this.stopping.abort();
        await this.active?.catch(() => {});
        clearTimeout(this.idle);
        await this.worker?.terminate();
    }

    private async run(op: Operation, guard: Admission, signal?: AbortSignal): Promise<QueryResult | Publication> {
        if (busy) throw new AnalyticsError('busy');
        const cancel = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal;
        if (cancel.aborted) throw new AnalyticsError('cancelled');
        busy = true;
        try {
            const worker = this.start();
            worker.ref();
            let discard = false;
            let cleanup: () => void = () => {};
            const task = new Promise<QueryResult | Publication>((resolve, reject) => {
                let committed = false;
                let preparing = false;
                let failure: AnalyticsError | undefined;
                const stop = () => {
                    if (!committed && !preparing) reject(new AnalyticsError('cancelled'));
                };
                const failed = () => {
                    discard = true;
                    reject(new AnalyticsError(committed ? 'durability-uncertain' : 'write-failed'));
                };
                const message = (reply: { gate?: Int32Array; name?: string; error?: AnalyticsError['code'];
                    result: QueryResult | Publication }) => {
                    if (reply.gate) {
                        try {
                            if (!('snapshot' in op) || committed || cancel.aborted) throw new AnalyticsError('cancelled');
                            guard('publish');
                            if (cancel.aborted) throw new AnalyticsError('cancelled');
                            this.store.analyticsSnapshot(op.namespace).publish(reply.name!);
                            committed = true;
                        } catch (error) {
                            failure = error instanceof AnalyticsError ? error :
                                new AnalyticsError(['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code!)
                                    ? 'no-space' : 'write-failed');
                        } finally {
                            Atomics.store(reply.gate, 0, committed ? 1 : -1);
                            Atomics.notify(reply.gate, 0);
                        }
                        return;
                    }
                    if (cancel.aborted && !committed) return reject(new AnalyticsError('cancelled'));
                    if (failure) return reject(failure);
                    if (reply.error) return reject(new AnalyticsError(reply.error));
                    try { guard('return'); resolve(reply.result); }
                    catch (error) { reject(error); }
                };
                worker.on('message', message);
                worker.once('error', failed);
                worker.once('exit', failed);
                cancel.addEventListener('abort', stop, { once: true });
                cleanup = () => {
                    worker.off('message', message);
                    worker.off('error', failed);
                    worker.off('exit', failed);
                    cancel.removeEventListener('abort', stop);
                };
                // Yield between bounded structured clones, including in the TS development runtime.
                async function send() {
                    if ('snapshot' in op) {
                        const { issues } = op.snapshot;
                        for (let i = 0; i < issues.length; i += 128) {
                            if (cancel.aborted) return;
                            worker.postMessage({ batch: issues.slice(i, i + 128) });
                            await setImmediate();
                        }
                        if (cancel.aborted) return;
                        // Once a temporary file can exist, decline the gate and wait for cleanup on abort.
                        preparing = true;
                        worker.postMessage({ ...op, snapshot: { ...op.snapshot, issues: [] } });
                    } else worker.postMessage(op);
                }
                send().catch(failed);
            });
            this.active = task;
            try { return await task; }
            finally {
                cleanup();
                if (cancel.aborted || discard) await worker.terminate();
                else {
                    this.idle = setTimeout(() => {
                        if (this.worker === worker) this.worker = undefined;
                        void worker.terminate();
                    }, 30_000);
                    this.idle.unref();
                    worker.unref();
                }
            }
        } finally { this.active = undefined; busy = false; }
    }

    /** Setup precedes the choice of a canonical Jira ID. Only the local binding and draft are in scope. */
    setup(maProjectId: string) {
        const local = digest([maProjectId]);
        const path = (kind: 'binding' | 'draft') => ['plugins', 'jira-analytics', kind + '-' + local + '.json'];
        return {
            binding: () => readBinding(maProjectId, () => this.store.read(path('binding'))),
            read: () => this.store.read(path('draft')),
            write: (value: unknown) => this.store.write(path('draft'), value, true),
        };
    }

    /** Bind only after the host has verified the project and pinned its connection/version. */
    open(identity: Identity, credentialTag: string, assertCurrent: Admission) {
        validateIdentity(identity);
        const { maProjectId, connectionId, jiraProjectId } = identity;
        const namespace = digest([maProjectId, connectionId, jiraProjectId]);
        const check = (phase: Parameters<Admission>[0]) => {
            if (this.stopping.signal.aborted) throw new AnalyticsError('cancelled');
            try { assertCurrent(phase); } catch { throw new AnalyticsError('stale'); }
        };
        const storage = new AnalyticsStorage(records(this.store, digest([maProjectId]), namespace), identity, check);
        const execute = (request: { query: Query; liveRunId?: string } | { snapshot: Snapshot }, signal?: AbortSignal) => {
            const runId = 'snapshot' in request ? request.snapshot.runId :
                request.query.kind === 'recheck' ? request.liveRunId : undefined;
            const { binding, state, preferences } = storage.context('start', runId);
            const context: ReadContext = { credentialTag, state, preferences, bindingRevision: binding.revision,
                scopeRevision: binding.scopeRevision, liveRunId: 'query' in request ? request.liveRunId : undefined };
            const guard: Admission = phase => {
                const now = storage.context(phase, runId);
                if (now.binding.revision !== binding.revision || now.state?.revision !== state?.revision ||
                    now.preferences?.revision !== preferences?.revision) throw new AnalyticsError('stale');
            };
            return this.run({ ...request, namespace, identity: storage.identity, context }, guard, signal);
        };
        const host = this;
        return {
            storage,
            snapshotStamp() {
                const s = host.store.analyticsSnapshot(namespace).stat();
                if (host.publication || !s?.isFile() || s.nlink !== 1n) throw new AnalyticsError('stale');
                return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.mode].join('/');
            },
            async query(query: Query, signal?: AbortSignal, liveRunId?: string) {
                // Serialize a read racing a replace. Re-read all guards and revisions after it settles.
                if (host.publication) await host.publication.catch(() => {});
                return await execute({ query, liveRunId }, signal) as QueryResult;
            },
            async replace(snapshot: Snapshot, signal?: AbortSignal) {
                if (host.publication) throw new AnalyticsError('busy');
                const write = execute({ snapshot }, signal) as Promise<Publication>;
                host.publication = write;
                try { return await write; }
                finally { host.publication = undefined; }
            },
        };
    }
}
