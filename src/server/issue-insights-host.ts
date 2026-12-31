import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Controller } from '../core/meetings/controller';
import type { WorkLifecycle } from '../core/work-lifecycle';
import { filesystemCapacity } from '../core/recording/space';
import type {
    Access, Edit, InsightsReader, InsightsStore, Link, MeetingKey, Publish, Published, Reply,
} from '../infrastructure/storage/issue-insights/contracts';
import { installedDatabase } from '../infrastructure/storage/issue-insights/database';
import { codeOf, ensure, StorageError } from '../infrastructure/storage/issue-insights/errors';
import { digest } from '../infrastructure/storage/issue-insights/validation';
import { buildMeetingContext, contextAlgorithm, type MeetingContext } from '../plugins/issue-insights/context';
import { transcriptMentions } from '../plugins/jira';
import type { LocalIssueReader } from '../plugins/jira-analytics/backend';
import { createAnalysis, type AnalysisServices } from './issue-insights-analysis';
import { meetingIssues, type createInsightContext, type InsightContext, type Permission } from './issue-insights-context';
import { InsightSources } from './issue-insights-sources';
import { openInsightsStore, type InsightsHost } from './issue-insights-storage';

type Grant = {
    access: Access; issueIds: string[]; context: ReturnType<InsightContext>;
    permission: Permission;
    view?: ReturnType<typeof meetingIssues>;
    analytics: boolean;
};
type Save = Publish & { createdMs: number };
type Options = {
    meetings: ConstructorParameters<typeof InsightSources>[0] & Pick<Controller, 'root' | 'readOnly' | 'recordingReserveBytes'>;
    schedules: ConstructorParameters<typeof InsightSources>[1];
    work: WorkLifecycle;
    models: AnalysisServices;
    context: ReturnType<typeof createInsightContext>;
    active(id: string): boolean;
    deleting: Set<string>;
};

/** One owner per composition. Only the lifecycle pair goes to the built-in plugin. */
export function createInsightsHost({ meetings, schedules, work, active, deleting, context, models }: Options) {
    const root = resolve(meetings.root);
    const reserveBytes = meetings.recordingReserveBytes;
    const grants = new Map<string, Grant>();
    const sources = new InsightSources(meetings, schedules, deleting, access => {
        const grant = grants.get(access.ticket);
        ensure(grant, 'denied');
        return grant.context;
    });
    const jobs = new Map<string, number>();
    let reader: LocalIssueReader | undefined;
    let store: InsightsStore | undefined;
    let activation: string | undefined;
    let initialized = false;
    let lifetime = new AbortController();
    const terminate = new AbortController();
    let startup = true;
    let queue = Promise.resolve();
    function exclusive(operation: () => Promise<void>) {
        const result = queue.then(operation);
        queue = result.catch(() => {});
        return work.track(result);
    }

    function enabled() {
        return !!activation && !!store && !meetings.readOnly && !work.stopping.aborted && active('issue-insights');
    }

    function authorize(access: Access) {
        const grant = grants.get(access.ticket);
        if (!grant || !enabled() || (grant.analytics && (!reader || !active('jira-analytics'))) || !isDeepStrictEqual(grant.access, access))
            return null;
        try {
            const generation = sources.generation();
            grant.permission.assertCurrent();
            return { generation, pageRevision: sources.pageRevision, issueIds: grant.issueIds,
                issueKeys: grant.view?.issues ?? grant.permission.issues };
        } catch {
            grants.delete(access.ticket);
            return null;
        }
    }

    const analysis = createAnalysis({
        ...models, work, run,
        context(p) {
            ensure(active('jira'), 'disabled');
            return meetingContext(p);
        },
        check({ mid, access, signal }, c) {
            ensure(!signal.aborted, 'cancelled');
            ensure(active('jira') && authorize(access), 'denied');
            const current = sources.lookup(access, mid);
            ensure(current && current !== 'unverified' && current.createdMs === c.createdMs &&
                current.transcriptVer === c.versions.transcript && current.sourcesHash === c.versions.sources && current.analysisSources, 'stale');
            return current.analysisSources;
        },
    });
    const host: InsightsHost = {
        analysisWrite: analysis.analysisWrite,
        work, authorize,
        lookup: sources.lookup.bind(sources),
        source: sources.source.bind(sources),
        planPage: sources.planPage.bind(sources),
        hasSpace: () => filesystemCapacity(root).availableBytes >= reserveBytes + 16 * 1024 * 1024,
    };

    function revoke() {
        activation = undefined;
        lifetime.abort();
        analysis.cancel();
        grants.clear();
        sources.invalidate();
    }

    async function open(create: boolean) {
        const result = await openInsightsStore({
            root, host, reserveBytes, create, readOnly: !!meetings.readOnly, terminate: terminate.signal,
            onClosed(closed) {
                // Unexpected exit. A later maintenance operation must verify and reopen the database.
                if (closed === store) {
                    store = undefined;
                    revoke();
                }
            },
        });
        if (!result.ok) throw new StorageError(result.code);
        return result.value;
    }

    const lifecycle = {
        activate(signal: AbortSignal) {
            const explicit = !startup;
            return exclusive(async () => {
                if (store) return;
                signal.throwIfAborted();
                work.assertOpen();
                const opened = await open(explicit && !initialized);
                initialized = true;
                if (signal.aborted || work.stopping.aborted) {
                    await opened.close();
                    throw Error('Activation cancelled');
                }
                lifetime = new AbortController();
                store = opened;
                activation = randomUUID();
            });
        },
        deactivate() {
            revoke();
            return exclusive(async () => {
                const old = store;
                store = undefined;
                await old?.close();
            });
        },
    };

    function remember(grant: Grant) {
        if (grants.size >= 32) grants.delete(grants.keys().next().value!);
        grants.set(grant.access.ticket, grant);
        return { ok: true as const, value: structuredClone(grant.access) };
    }

    async function access(projectId: string, signal: AbortSignal, reuse = false): Reply<Access> {
        if (!enabled()) return { ok: false, code: 'disabled' };
        if (reuse) for (const grant of grants.values()) {
            if (!grant.access.mid && grant.access.scope.localProject === projectId && authorize(grant.access))
                return { ok: true, value: structuredClone(grant.access) };
        }
        const read = reader, epoch = activation!;
        if (!read || !active('jira-analytics')) return { ok: false, code: 'denied' };
        const cancel = AbortSignal.any([signal, lifetime.signal, work.stopping]);
        work.activity(true);
        try {
            const permission = await read(projectId, cancel);
            ensure(!cancel.aborted && read === reader && epoch === activation && enabled() && active('jira-analytics'), 'denied');
            permission.assertCurrent();
            const { localProject, site, jiraProject, connectionId, scopeRev, bindingRev, accessRev,
                snapshotRev, criteriaRev, checkedMs } = permission;
            ensure(localProject === projectId, 'denied');
            const access: Access = {
                ticket: randomUUID(), activation: epoch, bindingRev, accessRev, snapshotRev, criteriaRev, checkedMs,
                scope: { localProject, site, jiraProject, connectionId, scopeRev },
            };
            const checked = context.restrict(access.scope, permission);
            return remember({ access, permission: checked, issueIds: [...checked.issues.keys()],
                analytics: true, context: context.forScope(access.scope, checked) });
        } catch { return { ok: false, code: cancel.aborted ? 'cancelled' : 'denied' }; }
        finally { work.activity(false); }
    }

    // A linked meeting can stand alone. A matching, live Analytics reader can
    // supplement its candidates and older results, never a different Jira project.
    async function meetingAccess(projectId: string, mid: string, signal: AbortSignal): Reply<Access> {
        if (!enabled()) return { ok: false, code: 'disabled' };
        for (const grant of grants.values()) {
            if (grant.access.mid === mid && grant.access.scope.localProject === projectId && authorize(grant.access))
                return { ok: true, value: structuredClone(grant.access) };
        }
        try {
            const linked = context.linked(mid);
            const project = !linked || linked.available ? await access(projectId, signal, true) : undefined;
            ensure(enabled() && !signal.aborted, 'cancelled');
            const base = project?.ok && (!linked || isDeepStrictEqual(project.value.scope, linked.scope)) ?
                grants.get(project.value.ticket) : undefined;
            const target = linked ?? base?.access;
            ensure(target && target.scope.localProject === projectId, 'denied');
            const { scope } = target;
            const permission = base?.permission ?? (linked && context.restrict(scope, {
                projectKey: linked.projectKey, linkedRevision: linked.linkedRevision,
                denied: new Set(linked.denied), issues: new Map(), titles: new Map(),
            }));
            ensure(permission, 'denied');
            const ticket: Access = { scope, mid, ticket: randomUUID(), activation: activation!,
                bindingRev: 'linkedRevision' in target ? target.linkedRevision : target.bindingRev,
                checkedMs: base?.access.checkedMs ?? Date.now() };
            const grant: Grant = { access: ticket, analytics: !!base, permission,
                issueIds: base?.issueIds ?? [], context: base?.context ?? context.forScope(scope, permission) };
            const result = remember(grant);
            sources.generation();
            const snapshot = sources.inspect(ticket, mid);
            if (!snapshot) {
                grants.delete(ticket.ticket);
                return { ok: false, code: 'denied' };
            }
            grant.view = meetingIssues(permission, snapshot.extra);
            const saved = snapshot.current;
            grant.permission = { ...permission, assertCurrent() {
                permission.assertCurrent();
                ensure(isDeepStrictEqual(linked, context.linked(mid)) &&
                    isDeepStrictEqual(saved, sources.lookup(ticket, mid)), 'denied');
            } };
            return result;
        } catch { return { ok: false, code: signal.aborted ? 'cancelled' : 'denied' }; }
    }

    function verify(access: Access, link: Link) {
        if (link.link !== 'verified') return;
        const permission = grants.get(access.ticket)?.permission;
        ensure(permission && permission.issues.get(link.issueId) === link.verifiedKey &&
            link.checkedMs === access.checkedMs, 'denied');
    }

    async function run<T>(mid: string | undefined, fn: (s: InsightsStore) => Reply<T>): Reply<T> {
        if (!store || !enabled()) return { ok: false, code: 'disabled' };
        if (mid && deleting.has(mid)) return { ok: false, code: 'denied' };
        if (mid) jobs.set(mid, (jobs.get(mid) ?? 0) + 1);
        try { return await fn(store); }
        catch (error) { return { ok: false, code: codeOf(error) }; }
        finally {
            if (mid) {
                const count = jobs.get(mid)! - 1;
                if (count) jobs.set(mid, count);
                else jobs.delete(mid);
            }
        }
    }

    // One prepared packet per explicit call. Hold the meeting busy across both SQL transactions.
    function saveMeetingResult(request: Save): Reply<Published> {
        return run(request.mid, async s => {
            const { signal, ...raw } = request;
            const { createdMs, ...p } = structuredClone(raw);
            const { access, mid, input, run, expectedEdit, expectedRev } = p;
            ensure(authorize(access), 'denied');
            ensure(!input.profile.extractor.startsWith('issue-llm-'), 'denied');
            for (const mention of p.packet.mentions) verify(access, mention.resolution);
            const begin = await s.beginAttempt({ access, mid, input, run, expectedEdit, expectedRev, signal, createdMs, force: true });
            if (!begin.ok) return begin;
            ensure(begin.value.action !== 'reuse', 'conflict');
            const result = await s.saveMeetingResult({ ...p, signal, expectedRev: begin.value.rev });
            if (!result.ok && result.code !== 'uncertain' && begin.value.action === 'started') {
                // A revocation before dispatch can leave this attempt running. Never retry publication.
                await s.finishUnsuccessful({ mid, scope: access.scope, run,
                    status: result.code === 'cancelled' ? 'cancelled' : 'failed', error: null });
            }
            return result;
        });
    }

    function meetingContext({ access, mid, signal }: MeetingKey): MeetingContext {
        ensure(!signal.aborted, 'cancelled');
        ensure((!access.mid || access.mid === mid) && authorize(access), 'denied');
        const { projectKey, issues } = grants.get(access.ticket)!.permission;
        const { createdMs, input, source } = sources.prepare(access, mid);
        const { transcriptVer: transcript, sourcesHash: sourcesVersion } = input;
        const analytics = access.snapshotRev;
        const fingerprint = digest('meeting-context', contextAlgorithm, mid, createdMs, access.scope, projectKey,
            transcript, sourcesVersion, analytics, access.bindingRev, access.accessRev);
        const value = buildMeetingContext({
            meetingId: mid, createdMs, projectKey,
            versions: { algorithm: contextAlgorithm, transcript, sources: sourcesVersion, analytics, fingerprint },
        }, source, transcriptMentions, issues);
        ensure(!signal.aborted, 'cancelled');
        ensure(authorize(access), 'denied');
        return value;
    }

    function extractContext(p: MeetingKey): Reply<MeetingContext> {
        return run(p.mid, async () => ({ ok: true, value: meetingContext(p) }));
    }

    const api: typeof analysis.api & InsightsReader & Pick<InsightsStore, 'getMeetingResult' | 'getMeetingObservations' | 'getProcessingState' | 'saveManualCorrection'> & {
        access: typeof access; meetingAccess: typeof meetingAccess; saveMeetingResult: typeof saveMeetingResult; extractContext: typeof extractContext;
        meetingObservationAccess(access: Access): Pick<Permission, 'issues' | 'titles'>;
        prepare(p: MeetingKey): Reply<ReturnType<InsightSources['prepare']>>;
    } = {
        ...analysis.api, access, meetingAccess, saveMeetingResult, extractContext,
        prepare: p => run(p.mid, async () => {
            ensure(!p.signal.aborted, 'cancelled');
            ensure((!p.access.mid || p.access.mid === p.mid) && authorize(p.access), 'denied');
            return { ok: true, value: sources.prepare(p.access, p.mid) };
        }),
        saveManualCorrection: (p: Edit) => run(p.mid, s => {
            if (p.patch.target === 'link') verify(p.access, p.patch.value);
            return s.saveManualCorrection(p);
        }),
        getIssueHistory: p => run(undefined, s => s.getIssueHistory(p)),
        getIssueMeetings: p => run(undefined, s => s.getIssueMeetings(p)),
        getIssuesByMeeting: p => run(p.mid, s => s.getIssuesByMeeting(p)),
        getMeetingResult: p => run(p.mid, s => s.getMeetingResult(p)),
        getMeetingObservations: p => run(p.mid, s => s.getMeetingObservations(p)),
        meetingObservationAccess(access) {
            ensure(authorize(access), 'denied');
            const grant = grants.get(access.ticket)!;
            return grant.view ?? grant.permission;
        },
        getProcessingState: p => run(p.mid, s => s.getProcessingState(p)),
    };

    // Only the project grant can span meetings. The chart interval authorizes
    // selection of the point, never a date filter on the underlying discussion.
    async function readHistory(projectId: string, issueId: string, criteriaRev: string, signal: AbortSignal, start?: string) {
        const grant = await access(projectId, signal, true);
        if (!grant.ok || grant.value.criteriaRev !== criteriaRev) return { items: [] };
        const items: { createdMs: number; kind: string; body: string }[] = [];
        const limit = 16;
        let cursor = start;
        do {
            const revision = sources.pageRevision;
            const result = await api.getIssueHistory({ access: grant.value, issueId, signal, meetingView: true,
                limit: items.length === limit ? limit : limit - items.length, ...(cursor && { cursor }) });
            if (!result.ok) {
                if (result.code === 'denied' || result.code === 'disabled') return { items: [] };
                throw new StorageError(result.code);
            }
            // A cold scan can discover a changed source and invalidate its own
            // continuation. Restart only an unpublished first page, never append
            // across versions to rows the browser has already displayed.
            if (revision !== sources.pageRevision && (result.value.next || items.length === limit)) {
                if (start) throw new StorageError('cursor');
                items.length = 0;
                cursor = undefined;
                continue;
            }
            // A raw cursor can lead only to inaccessible meetings. Offer another
            // page only after finding a readable row, then recheck it on demand.
            if (items.length === limit && result.value.items.length) return { items, nextCursor: cursor };
            for (const { createdMs, kind, body } of result.value.items) items.push({ createdMs, kind, body });
            if (!result.value.next) return { items };
            cursor = result.value.next;
        } while (!signal.aborted);
        throw new StorageError('cancelled');
    }

    async function readMatches(projectId: string, ids: readonly string[], criteriaRev: string, signal: AbortSignal) {
        if (!ids.length) return [];
        const grant = await access(projectId, signal, true);
        if (!grant.ok || grant.value.criteriaRev !== criteriaRev) return [];
        const keys = authorize(grant.value)?.issueKeys;
        const issueIds = [...new Set(ids)].filter(id => keys?.has(id));
        if (!issueIds.length) return [];
        const matches = new Set<string>();
        let cursor: string | undefined;
        do {
            const revision = sources.pageRevision;
            const result = await run(undefined, s => s.getIssueInsightMatches({
                access: grant.value, issueIds, signal, limit: 100, ...(cursor && { cursor }),
            }));
            if (!result.ok) return [];
            // A cold source scan may invalidate the cursor before it can be reused.
            if (revision !== sources.pageRevision && (cursor || result.value.next)) {
                matches.clear();
                cursor = undefined;
                continue;
            }
            for (const { issueId } of result.value.items) matches.add(issueId);
            if (matches.size === issueIds.length || !result.value.next)
                return !signal.aborted && authorize(grant.value) ? [...matches] : [];
            cursor = result.value.next;
        } while (!signal.aborted);
        return [];
    }

    function purge(mid: string) {
        sources.invalidate(mid);
        const identity = installedDatabase(root);
        if (!identity && !store && !initialized) return;
        ensure(identity, 'corrupt');
        return exclusive(async () => {
            const db = store ?? await open(false);
            try {
                const result = await db.deleteMeetingData({ mid, signal: work.cancellation });
                if (!result.ok) throw new StorageError(result.code);
            } finally { if (db !== store) await db.close(); }
            ensure(identity && installedDatabase(root) === identity, 'corrupt');
        });
    }

    return {
        api, lifecycle, purge, history: { enabled, read: readHistory, matches: readMatches },
        started() { startup = false; },
        busy: (mid: string) => jobs.has(mid),
        invalidate: (mid: string) => sources.invalidate(mid),
        cancelAnalysis: analysis.cancel,
        registerReader(next?: LocalIssueReader) {
            for (const [id, grant] of grants) if (grant.analytics) grants.delete(id);
            reader = next;
        },
        terminate() { terminate.abort(); },
        async close() { await queue; if (store) await lifecycle.deactivate(); },
    };
}
