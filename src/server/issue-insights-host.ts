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
import type { InsightContext } from './issue-insights-context';
import { InsightSources } from './issue-insights-sources';
import { openInsightsStore, type InsightsHost } from './issue-insights-storage';

type Grant = {
    access: Access; issueIds: string[]; context: ReturnType<InsightContext>;
    permission: Awaited<ReturnType<LocalIssueReader>>;
};
type Save = Publish & { createdMs: number };
type Options = {
    meetings: ConstructorParameters<typeof InsightSources>[0] & Pick<Controller, 'root' | 'readOnly' | 'recordingReserveBytes'>;
    schedules: ConstructorParameters<typeof InsightSources>[1];
    work: WorkLifecycle;
    models: AnalysisServices;
    context: InsightContext;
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
        if (!grant || !enabled() || !reader || !active('jira-analytics') || !isDeepStrictEqual(grant.access, access))
            return null;
        try {
            grant.permission.assertCurrent();
            return { generation: sources.generation(), pageRevision: sources.pageRevision, issueIds: grant.issueIds, issueKeys: grant.permission.issues };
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

    async function access(projectId: string, signal: AbortSignal, reuse = false): Reply<Access> {
        if (!enabled()) return { ok: false, code: 'disabled' };
        if (reuse) for (const grant of grants.values()) {
            if (grant.access.scope.localProject === projectId && authorize(grant.access))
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
            if (grants.size >= 32) grants.delete(grants.keys().next().value!);
            grants.set(access.ticket, {
                access, permission, issueIds: [...permission.issues.keys()],
                context: context(access.scope, permission),
            });
            return { ok: true, value: structuredClone(access) };
        } catch { return { ok: false, code: cancel.aborted ? 'cancelled' : 'denied' }; }
        finally { work.activity(false); }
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
        ensure(authorize(access), 'denied');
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
        access: typeof access; saveMeetingResult: typeof saveMeetingResult; extractContext: typeof extractContext;
        meetingObservationAccess(access: Access): Grant['permission'];
        prepare(p: MeetingKey): Reply<ReturnType<InsightSources['prepare']>>;
    } = {
        ...analysis.api, access, saveMeetingResult, extractContext,
        prepare: p => run(p.mid, async () => {
            ensure(!p.signal.aborted, 'cancelled');
            ensure(authorize(p.access), 'denied');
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
            return grants.get(access.ticket)!.permission;
        },
        getProcessingState: p => run(p.mid, s => s.getProcessingState(p)),
    };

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
        api, lifecycle, purge,
        started() { startup = false; },
        busy: (mid: string) => jobs.has(mid),
        invalidate: (mid: string) => sources.invalidate(mid),
        cancelAnalysis: analysis.cancel,
        registerReader(next?: LocalIssueReader) { analysis.cancel(); grants.clear(); reader = next; },
        terminate() { terminate.abort(); },
        async close() { await queue; if (store) await lifecycle.deactivate(); },
    };
}
