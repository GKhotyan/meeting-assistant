import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AnalyticsError, JiraReadError, type JiraProject, type JiraProjectReader, type JiraProjectSelection,
    type JiraProjectSession } from '../../plugin-sdk';
import { MAX_COMPLETION_STATUSES, isTimestamp, type TimeRange } from './model';
import type { Query, QueryResult } from './query';
import { selection, validateCatalog, type Admission, type AnalyticsStorage, type Binding, type Failure,
    type Identity, type Snapshot, type StoredCatalog } from './storage';
import { catalog, directories, synchronize, verifyProject, type Counters, type Run } from './sync';

export type JobInput = { action: 'discover'; key?: string } | { action: 'load' | 'refresh'; range: TimeRange };
export interface Progress extends Counters {
    runId: string;
    action: JobInput['action'];
    status: 'running' | 'succeeded' | 'failed' | 'cancelled';
    startedMs: number;
    finishedMs?: number;
    requests: number;
    retryAt?: number;
    errorCode?: Failure | 'stale' | 'budget' | 'rate-limited';
    resultRevision?: string;
    warningCode?: 'metadata-write-failed';
}
interface Scope {
    snapshotStamp?(): string;
    storage: AnalyticsStorage;
    query(query: Query, signal?: AbortSignal, liveRunId?: string): Promise<QueryResult>;
    replace(snapshot: Snapshot, signal?: AbortSignal): Promise<{ revision: string; durable: boolean }>;
}
interface Draft {
    schemaVersion: 1;
    runId: string;
    revision: string;
    project: JiraProject;
    catalog: StoredCatalog;
    input: { action: 'discover'; key?: string };
    formVersion: string;
    previousRun?: string;
}
interface Clock {
    now(): number;
    random(): number;
    sleep(ms: number, signal: AbortSignal): Promise<void>;
}
export interface Dependencies {
    reader: JiraProjectReader;
    credentialTag(session: JiraProjectSession): string;
    open(identity: Identity, credentialTag: string, guard: Admission): Scope;
    setup(id: string): { binding(): Binding | undefined; read(): unknown; write(value: unknown): void };
    activity(busy: boolean): void;
    stopping?: AbortSignal;
    time?: Clock;
}

const budget = 15 * 60_000;
const system: Clock = { now: Date.now, random: Math.random, sleep: (ms, signal) => sleep(ms, undefined, { signal }) };
const key = randomBytes(32);
function version(...parts: unknown[]) {
    return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}
function stale(): never { throw new AnalyticsError('stale'); }
function identity(binding: Binding): Identity {
    const { maProjectId, jiraProjectId, site, connectionId } = binding;
    return { maProjectId, jiraProjectId, site, connectionId };
}

function catalogStamp(tag: string, binding: Binding, catalog: StoredCatalog) {
    return createHmac('sha256', tag).update(JSON.stringify([binding.maProjectId, binding.revision, catalog])).digest('hex');
}

class Slots {
    private queue = new Set<() => void>();
    constructor(private free: number) {}
    async use<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
        signal.throwIfAborted();
        if (this.free) this.free--;
        else await new Promise<void>((resolve, reject) => {
            const stop = () => { this.queue.delete(next); reject(new AnalyticsError('cancelled')); };
            const next = () => { signal.removeEventListener('abort', stop); resolve(); };
            this.queue.add(next);
            signal.addEventListener('abort', stop, { once: true });
        });
        try {
            signal.throwIfAborted();
            return await operation();
        } finally {
            const next = this.queue.values().next().value;
            if (next) { this.queue.delete(next); next(); }
            else this.free++;
        }
    }
}

class Connection {
    private slots = new Slots(2);
    private pausedUntil = 0;
    constructor(private time: Clock) {}

    async request<T>(progress: Progress, signal: AbortSignal, check: () => void, operation: () => Promise<T>): Promise<T> {
        const deadline = progress.startedMs + budget;
        const wait = async (until: number) => {
            progress.retryAt = until;
            if (until >= deadline) throw new JiraReadError('timeout');
            const ms = until - this.time.now();
            if (ms > 0) await this.time.sleep(ms, signal);
            check();
            delete progress.retryAt;
        };
        return this.slots.use(signal, async () => {
            for (let attempt = 0; ; attempt++) {
                while (this.pausedUntil > this.time.now()) await wait(this.pausedUntil);
                check();
                progress.requests++;
                try { return await operation(); }
                catch (error) {
                    if (!(error instanceof JiraReadError)) throw error;
                    const { status, code, retryAfterMs } = error;
                    if (!(status === 429 || status && status >= 500 && status <= 599 ||
                        code === 'timeout' || code === 'network')) throw error;
                    const delay = retryAfterMs ?? Math.round(2000 * 2 ** Math.min(attempt, 2) * (0.8 + this.time.random() * 0.4));
                    const until = this.time.now() + delay;
                    if (status === 429) this.pausedUntil = Math.max(this.pausedUntil, until);
                    if (attempt === 3 || until >= deadline) {
                        progress.retryAt = until;
                        throw error;
                    }
                    await wait(until);
                }
            }
        });
    }
}

function failure(error: unknown): NonNullable<Progress['errorCode']> {
    if (error instanceof AnalyticsError) {
        switch (error.code) {
            case 'no-space': case 'too-large': case 'durability-uncertain': case 'write-failed': case 'stale':
            case 'cancelled': return error.code;
            case 'restricted': return 'access';
        }
    }
    if (error instanceof JiraReadError) {
        if (error.status === 429) return 'rate-limited';
        if (error.status === 401 || error.status === 403 || error.status === 404) return 'access';
        if (error.status && error.status >= 500 || error.code === 'network' || error.code === 'timeout') return 'network';
        if (['connection-changed','link-changed','project-missing','stale-form'].includes(error.code)) return 'stale';
    }
    return 'incomplete';
}

/** One coordinator per plugin instance, retained across enable/disable. No startup or scheduled reads. */
export class AnalyticsJobs {
    private active = true;
    private stopped = false;
    private generation: string = crypto.randomUUID();
    private runs = new Map<string, { progress: Progress; controller: AbortController; done: Promise<Progress> }>();
    private latest = new Map<string, { progress: Progress; target: JiraProjectSelection; readerVersion: string;
        destination: { site: string; project: Partial<JiraProject> }; range?: TimeRange }>();
    private connections = new Map<string, Connection>();
    private worker = new Slots(1);
    private time: Clock;

    constructor(private deps: Dependencies) { this.time = deps.time ?? system; }

    private enabled() {
        if (!this.active || this.stopped || this.deps.stopping?.aborted) throw new AnalyticsError('cancelled');
    }
    private form(id: string, input: JobInput, localOnly = false, draft?: Draft) {
        this.enabled();
        if (!input || !['discover','load','refresh'].includes(input.action) ||
            Object.keys(input).some(k => k !== 'action' && k !== (input.action === 'discover' ? 'key' : 'range')) ||
            input.action !== 'discover' && (!input.range || Object.keys(input.range).some(k => !['startMs','endMs'].includes(k))))
            throw new AnalyticsError('invalid-query');
        const { reader } = this.deps;
        const description = reader.describe(id);
        const setup = this.deps.setup(id);
        const binding = setup.binding();
        const linked = description.linkedProject;
        const sameAccount = binding && binding.site === description.site && binding.connectionId === description.connectionId;
        let target: JiraProjectSelection;
        if (input.action === 'discover' && input.key !== undefined) {
            // A conflicting shared link may only be overridden by explicitly rechecking
            // the previously confirmed Analytics ID, never by redirecting a key lookup.
            if (linked) {
                if (!sameAccount || binding.key !== input.key || linked.id === binding.jiraProjectId)
                    throw new JiraReadError('link-changed');
                target = { source: 'analytics', id: binding.jiraProjectId, key: binding.key, revision: binding.revision };
            } else target = { source: 'key', key: input.key };
        } else if (!localOnly && input.action === 'discover' && linked) {
            target = { source: 'linked', id: linked.id, revision: linked.revision };
        } else {
            if (!binding || !sameAccount || binding.source === 'analytics' && binding.linkedRevision !== linked?.revision) return stale();
            target = selection(binding);
        }
        const form = reader.prepare(id, target);
        const session = reader.open(id, target, form.formVersion);
        const tag = this.deps.credentialTag(session);
        const generation = this.generation;
        const open = (identity: Identity) => this.deps.open(identity, tag, phase => {
            session.assertCurrent();
            if ((phase !== 'start' || localOnly) && (generation !== this.generation || !this.active)) stale();
        });
        const scope = binding && sameAccount && (target.source === 'key' ? target.key === binding.key :
            target.id === binding.jiraProjectId) ? open(identity(binding)) : undefined;
        const preferences = scope?.storage.preferences();
        let range: TimeRange | undefined;
        if (input.action !== 'discover') {
            if (!scope || !preferences?.initialized || !preferences.completionIds?.length ||
                preferences.completionIds.length > MAX_COMPLETION_STATUSES) throw new AnalyticsError('invalid-preferences');
            const { startMs, endMs } = input.range;
            if (!isTimestamp(startMs) || !isTimestamp(endMs) || startMs >= endMs || startMs >= this.time.now() ||
                startMs < Date.UTC(100, 0) || endMs >= Date.UTC(9999, 0)) throw new AnalyticsError('invalid-query');
            range = { startMs, endMs };
        }
        const completionIds = range ? preferences!.completionIds : undefined;
        const stateRevision = range ? scope!.storage.state()?.revision : undefined;
        const previousRun = draft ? draft.previousRun : this.latest.get(id)?.progress.runId;
        const formVersion = version(id, generation, input.action, form.formVersion, binding?.revision, previousRun,
            preferences?.revision, stateRevision, range, completionIds);
        const preview = { ...form, formVersion, range, completionIds };
        return { setup, scope, session, preview, linked, target, open, binding, preferences, tag, range, stateRevision, previousRun, readerVersion: form.formVersion };
    }
    prepare(id: string, input: JobInput) {
        return this.form(id, input).preview;
    }
    local(id: string) {
        const { scope } = this.form(id, { action: 'discover' }, true);
        if (!scope) return stale();
        return {
            ...scope,
            query: (query: Query, signal = new AbortController().signal, liveRunId?: string) =>
                this.worker.use(signal, () => scope.query(query, signal, liveRunId)),
        };
    }
    draft(id: string) {
        this.enabled();
        const draft = this.deps.setup(id).read() as Draft | undefined;
        if (!draft || 'attempt' in draft || 'confirmed' in draft) return;
        const { revision, ...content } = draft;
        if (revision !== version(content) || draft.schemaVersion !== 1 ||
            this.latest.get(id)?.progress.runId !== draft.runId ||
            this.form(id, draft.input, false, draft).preview.formVersion !== draft.formVersion) return stale();
        validateCatalog(draft.catalog);
        return draft;
    }
    confirm(id: string, revision: string, projectId: string) {
        if (this.runs.has(id)) throw new AnalyticsError('busy');
        const draft = this.draft(id);
        if (!draft || draft.revision !== revision || draft.project.id !== projectId) return stale();
        const { open, preview, target, binding, linked, setup, tag } = this.form(id, draft.input);
        const { key, name } = draft.project;
        const { site, connectionId } = preview;
        const scope = open({ maProjectId: id, jiraProjectId: projectId, connectionId, site });
        const saved = scope.storage.saveBinding(target.source === 'linked'
            ? { source: 'linked', linkedRevision: target.revision, key, name }
            : { source: 'analytics', linkedRevision: linked?.revision, key, name }, binding?.revision);
        // Keep the verified directory usable between confirmation and the first successful load.
        // Bind it to this credential version and binding even across a process restart.
        setup.write({ confirmed: saved.revision, catalog: draft.catalog,
            stamp: catalogStamp(tag, saved, draft.catalog) });
        return saved;
    }

    confirmedCatalog(id: string) {
        const { setup, binding, tag } = this.form(id, { action: 'discover' }, true);
        const saved = setup.read() as { confirmed: string; catalog: StoredCatalog; stamp: string } | undefined;
        if (!binding || saved?.confirmed !== binding.revision) return;
        if (saved.stamp !== catalogStamp(tag, binding, saved.catalog)) return;
        validateCatalog(saved.catalog);
        return saved.catalog;
    }

    progress(id: string, runId?: string) {
        const latest = this.latest.get(id);
        if (!latest || runId !== undefined && latest.progress.runId !== runId) return;
        try {
            if (this.deps.reader.prepare(id, latest.target).formVersion !== latest.readerVersion) return;
        } catch { return; }
        return { ...latest.progress, destination: latest.destination, range: latest.range };
    }
    cancel(id: string, runId: string) {
        const job = this.runs.get(id);
        if (job?.progress.runId === runId) job.controller.abort();
    }
    start(id: string, input: JobInput, formVersion: string, admission?: AbortSignal) {
        this.enabled();
        if (admission?.aborted) throw new AnalyticsError('cancelled');
        if (this.runs.has(id)) throw new AnalyticsError('busy');
        // Admission and reservation are synchronous. The route signal expires as soon as the handler returns.
        const request = structuredClone(input);
        const form = this.form(id, request);
        if (formVersion !== form.preview.formVersion) return stale();
        const controller = new AbortController();
        const runId = crypto.randomUUID();
        const progress: Progress = { runId, action: request.action, status: 'running', startedMs: this.time.now(),
            phase: 'Loading project settings', found: 0, processed: 0, excluded: 0, requests: 0 };
        const timeout = setTimeout(() => controller.abort('budget'), budget);
        const signal = this.deps.stopping ? AbortSignal.any([controller.signal, this.deps.stopping]) : controller.signal;
        const done = Promise.resolve().then(() => this.execute(id, request, form, progress, signal)).finally(() => {
            clearTimeout(timeout);
            if (this.runs.get(id)?.progress === progress) this.runs.delete(id);
            this.deps.activity(false);
        }).then(() => ({ ...progress }));
        this.runs.set(id, { controller, progress, done });
        this.latest.set(id, { progress, target: form.target, readerVersion: form.readerVersion, range: form.range,
            destination: { site: form.preview.site, project: form.preview.project } });
        this.deps.activity(true);
        return { runId, done };
    }

    private async execute(id: string, input: JobInput, form: ReturnType<AnalyticsJobs['form']>, progress: Progress,
        signal: AbortSignal) {
        const { session, scope, setup, preview, binding, preferences, range, tag } = form;
        const { runId, startedMs } = progress;
        const storage = scope?.storage;
        const connection = this.connections.get(preview.connectionId) ?? new Connection(this.time);
        this.connections.set(preview.connectionId, connection);
        let checking = false, begun = false;
        const check = () => {
            signal.throwIfAborted();
            if (this.runs.get(id)?.progress !== progress || this.time.now() >= startedMs + budget) stale();
            session.assertCurrent();
            if (begun) storage!.context('start', runId);
            else if (setup.binding()?.revision !== binding?.revision) stale();
        };
        const run: Run = {
            signal, session, progress, check, now: () => this.time.now(),
            read: operation => connection.request(progress, signal, check, operation),
            restrict: denied => { if (checking) storage!.restrict(runId, denied); },
        };
        try {
            check();
            if (storage) {
                if (storage.preferences()?.revision !== preferences?.revision ||
                    range && storage.state()?.revision !== form.stateRevision) stale();
                storage.begin(runId, false, startedMs);
                begun = checking = true;
            }
            if (input.action === 'discover') {
                // Invalidate any earlier unconfirmed choice before contacting Jira. This is also the
                // only durable attempt marker available before a canonical namespace exists.
                setup.write({ schemaVersion: 1, connectionId: preview.connectionId,
                    attempt: { runId, startedMs, status: 'running' } });
            }
            const project = await verifyProject(run);
            const inputCatalog = await directories(run, input.action === 'discover');
            check();
            if (input.action === 'discover') {
                const content = { schemaVersion: 1, runId, project, catalog: catalog(inputCatalog, preferences),
                    input, formVersion: preview.formVersion, previousRun: form.previousRun };
                const revision = version(content);
                setup.write({ ...content, revision });
                progress.resultRevision = revision;
                if (checking) storage!.finishCheck(runId, 'preserve');
                checking = false;
            } else {
                if (!scope || !storage || !preferences || !range || project.id !== storage.identity.jiraProjectId) stale();
                const previous = new Set<string>();
                await this.worker.use(signal, async () => {
                    let cursor: number | undefined;
                    do {
                        check();
                        const result = await scope.query({ kind: 'recheck', cursor }, signal, runId).catch(error => {
                            // A damaged cache has no trustworthy IDs. Invalidate its grant before
                            // rebuilding from Jira, even if the new publication later fails.
                            if (cursor !== undefined || !(error instanceof AnalyticsError) ||
                                !['corrupt', 'unsupported-schema', 'too-large'].includes(error.code)) throw error;
                            storage.invalidateSnapshot(runId);
                            return { status: 'recheck' as const, items: [], nextCursor: undefined, priorityColors: undefined };
                        });
                        if (result.status !== 'recheck') return stale();
                        if (cursor === undefined) inputCatalog.priorityColors = result.priorityColors;
                        for (const id of result.items) previous.add(id);
                        cursor = result.nextCursor;
                    } while (cursor !== undefined);
                });
                const { restoredIds, ...data } = await synchronize(run, inputCatalog, preferences, range, previous, startedMs);
                progress.phase = 'Saving results';
                const publication = await this.worker.use(signal, () => {
                    check();
                    const { grant } = storage.finishCheck(runId, { projectVerified: true, restoredIds });
                    checking = false;
                    return scope.replace({ ...data, schemaVersion: 1, runId, grant, revision: crypto.randomUUID(),
                        credentialTag: tag, identity: storage.identity, sourceRevision: preview.formVersion,
                        savedAtMs: this.time.now() }, signal);
                });
                progress.resultRevision = publication.revision;
                if (!publication.durable) throw new AnalyticsError('durability-uncertain');
                // The worker has confirmed publication. A later metadata write cannot undo it.
                try { storage.finish(runId); }
                catch { progress.warningCode = 'metadata-write-failed'; }
                if (binding && (binding.key !== project.key || binding.name !== project.name)) {
                    const { source, linkedRevision } = binding;
                    try { storage.saveBinding({ source, linkedRevision, key: project.key, name: project.name }, binding.revision); }
                    catch { progress.warningCode = 'metadata-write-failed'; }
                }
                progress.status = 'succeeded';
                return;
            }
            storage?.finish(runId);
            progress.status = 'succeeded';
        } catch (error) {
            const code = signal.aborted ? (signal.reason === 'budget' ? 'budget' : 'cancelled') : failure(error);
            progress.status = code === 'cancelled' ? 'cancelled' : 'failed';
            progress.errorCode = code;
            if (input.action === 'discover' && this.runs.get(id)?.progress === progress) {
                try {
                    setup.write({ schemaVersion: 1, connectionId: preview.connectionId,
                        attempt: { runId, startedMs, finishedMs: this.time.now(), status: progress.status, error: code } });
                } catch { progress.errorCode = 'write-failed'; }
            }
            if (begun) {
                try {
                    if (checking) {
                        if (error instanceof JiraReadError) {
                            if (error.status === 401) storage!.restrict(runId, 'project');
                            if (error.movedIds?.length) storage!.restrict(runId, error.movedIds);
                        }
                        storage!.finishCheck(runId, 'preserve');
                    }
                    storage!.finish(runId, code === 'budget' || code === 'rate-limited' ? 'network' : code === 'stale' ? 'incomplete' : code);
                } catch (cleanup) {
                    // A stale run cannot clear another writer's marker. A failed durable denial stays closed.
                    if (code !== 'durability-uncertain' && cleanup instanceof AnalyticsError && cleanup.code === 'write-failed') progress.errorCode = cleanup.code;
                }
            }
        } finally { progress.finishedMs = this.time.now(); }
    }

    async deactivate() {
        this.active = false;
        this.generation = crypto.randomUUID();
        const running = [...this.runs.values()];
        this.runs.clear();
        for (const job of running) job.controller.abort();
        const deadline = new AbortController();
        try {
            await Promise.race([Promise.allSettled(running.map(job => job.done)), sleep(2000, undefined, { signal: deadline.signal })]);
        } finally { deadline.abort(); }
    }
    enable() {
        if (!this.stopped) this.active = true;
    }
    shutdown() {
        this.stopped = true;
        return this.deactivate();
    }
}
