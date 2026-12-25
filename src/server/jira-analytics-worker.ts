import { parentPort, workerData } from 'node:worker_threads';
import { PublishedWriteError } from '../core/write-json';
import { filesystemCapacity } from '../core/recording/space';
import { analyticsSnapshotBytes, ScopedStore } from '../infrastructure/storage/scoped-store';
import { AnalyticsError, type AnalyticsSnapshotStore } from '../plugin-sdk';
import { readSnapshot, replaceSnapshot, type Identity, type Snapshot, type StoredIssue } from '../plugins/jira-analytics/storage';
import { localQueries, type Query, type ReadContext } from '../plugins/jira-analytics/query';

export type Operation = { namespace: string; identity: Identity; context: ReadContext } &
    ({ query: Query } | { snapshot: Snapshot });

const root: string = workerData.root;
const store = new ScopedStore(root);
const channel = parentPort!;
let cached: { stamp: string; query: ReturnType<typeof localQueries> } | undefined;
let issues: StoredIssue[] = [];

function publish(name: string) {
    // Only the worker waits. Main owns the final synchronous current-check + rename.
    const gate = new Int32Array(new SharedArrayBuffer(4));
    channel.postMessage({ name, gate });
    Atomics.wait(gate, 0, 0);
    if (Atomics.load(gate, 0) !== 1) throw new AnalyticsError('write-failed');
}

function execute(op: Operation) {
    const file = store.analyticsSnapshot(op.namespace);
    const port: AnalyticsSnapshotStore = {
        read() {
            const stat = file.stat();
            if (!stat) return undefined;
            if (stat.size > analyticsSnapshotBytes) throw new AnalyticsError('too-large');
            return file.read();
        },
        replace(value) {
            try {
                file.replace(value, bytes => {
                    if (filesystemCapacity(root).availableBytes < workerData.reserve + bytes)
                        throw new AnalyticsError('no-space');
                }, publish);
            } catch (error) {
                if (error instanceof AnalyticsError) throw error;
                if (error instanceof PublishedWriteError) throw new AnalyticsError('durability-uncertain');
                if (error instanceof Error && error.message === 'Stored data exceeds limit') throw new AnalyticsError('too-large');
                if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code!)) throw new AnalyticsError('no-space');
                throw new AnalyticsError('write-failed');
            }
        },
    };
    if ('snapshot' in op) {
        cached = undefined;
        op.snapshot.issues = issues;
        return replaceSnapshot(port, op.identity, op.snapshot, op.context.state!, op.context.credentialTag);
    }
    const stat = file.stat();
    if (!stat) return localQueries()(op.query, op.context);
    const stamp = [op.namespace, op.identity.site, stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size, stat.nlink, stat.mode].join('/');
    if (cached?.stamp !== stamp) {
        cached = undefined;
        cached = { stamp, query: localQueries(readSnapshot(port, op.identity)) };
    }
    return cached.query(op.query, op.context);
}

channel.on('message', (message: Operation | { batch: StoredIssue[] }) => {
    if ('batch' in message) {
        issues.push(...message.batch);
        return;
    }
    try { channel.postMessage({ result: execute(message) }); }
    catch (error) { channel.postMessage({ error: error instanceof AnalyticsError ? error.code : 'corrupt' }); }
    finally { issues = []; }
});
