import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { PluginRouteConflict, type JiraProjectReader, type JiraProjectSession, type PluginContext,
    type PluginEvent, type PluginRoute } from '../../plugin-sdk';
import { savedConnection } from './client';
import { AdditionalAccessDenied, collect, query, selection, type Selection } from './additional-search';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sign = (key: string | Buffer, value: unknown) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
export const additionalKey = (mid: string) => 'additional-' + hash(mid);
type Slot = 'start' | 'manual';
type Scope = {
    localProjectId: string; site: string; projectId: string; projectKey: string; connectionId: string;
    linkRevision: string; scopeVersion: string;
};
export type AdditionalSnapshot = Scope & Awaited<ReturnType<typeof collect>> & {
    schemaVersion: 1; meetingId: string; meetingCreatedAt: string; origin: Slot; meetingStartedAt: string | null;
    mode: Selection['mode']; configurationVersion: string; summary: boolean; insights: boolean;
    requestedAt: string; receivedAt: string; fingerprint: string; seal: string;
};
type Attempt = {
    origin: Slot; status: 'Fetching' | 'Completed' | 'Partial' | 'Failed'; requestedAt: string;
    scopeVersion: string; configurationVersion: string; id: string; error?: string;
};
type SavedFilter = { config: Selection; seal: string };
type RecordV1 = { schemaVersion: 1; meetingId: string; selected?: Slot; startFilter?: SavedFilter; manualFilter?: SavedFilter; deniedSnapshots?: string[]; start?: AdditionalSnapshot; manual?: AdditionalSnapshot; attempt?: Attempt };
export type MeetingProof = {
    scope: Scope;
    seal(value: unknown): string;
};
export type AdditionalReader = {
    meetingProof(mid: string): MeetingProof | undefined;
    event(event: PluginEvent, config?: unknown): void;
    read(mid: string, consumer: 'summary' | 'insights'): AdditionalSnapshot | undefined;
};
export type AdditionalPorts = {
    checkCards?(scope: Scope, keys: string[], prior: Record<string, string>):
        (confirmed: Record<string, string>, denied: Set<string>) => void;
    reader: JiraProjectReader;
    credentialTag(session: JiraProjectSession): string;
    register(service?: AdditionalReader): void;
    verify(mid: string): void;
    canWrite(mid: string): boolean;
    publish(mid: string, value: RecordV1, guard: () => void): Promise<void>;
    activity(mid: string, busy: boolean): void;
    invalidate(mid: string): void;
};

const stale = () => new PluginRouteConflict('The meeting, saved result or Jira settings changed. Review the selection again.');
function requireValue(value: unknown): asserts value {
    if (!value) throw stale();
}
const now = () => new Date().toISOString();
const terminal = (status: string) => ['completed', 'failed', 'interrupted'].includes(status);

export function additionalIssues(ports: AdditionalPorts, transport: typeof fetch) {
    const running = new Map<string, AbortController>();
    let context: PluginContext;
    let lifetime = new AbortController();
    let reviewKey = randomBytes(32);
    // The controller admits one live recording. Its launch plan never comes from disk.
    let planned: { mid: string; config: unknown } | undefined;

    function destination(localProjectId?: string) {
        if (!localProjectId) throw new PluginRouteConflict('Assign a project to this meeting and link it to Jira.');
        const connection = savedConnection(context);
        const link = ports.reader.describe(localProjectId).linkedProject;
        if (!link || !connection) throw new PluginRouteConflict('Save a Jira connection and link this project to Jira first.');
        const choice = { source: 'linked' as const, id: link.id, revision: link.revision };
        const form = ports.reader.prepare(localProjectId, choice);
        const session = ports.reader.open(localProjectId, choice, form.formVersion);
        const key = ports.credentialTag(session);
        const base = { localProjectId, site: link.site, projectId: link.id, projectKey: link.key,
            connectionId: form.connectionId, linkRevision: link.revision };
        const scope = { ...base, scopeVersion: sign(key, ['jira-additional/v1', base]) };
        const formVersion = sign(reviewKey, [scope, form.formVersion]);
        return { connection, session, key, scope, link, formVersion };
    }

    function load(mid: string) {
        const saved = context.storage.read(additionalKey(mid)) as RecordV1 | undefined;
        if (saved === undefined) return { schemaVersion: 1, meetingId: mid } as RecordV1;
        requireValue(saved?.schemaVersion === 1 && saved.meetingId === mid &&
            (saved.selected === undefined || (saved.selected === 'start' || saved.selected === 'manual') && saved[saved.selected]) &&
            saved.attempt && ['Fetching', 'Failed', 'Completed', 'Partial'].includes(saved.attempt.status) &&
            (saved.attempt.origin === 'start' || saved.attempt.origin === 'manual') &&
            typeof saved.attempt.id === 'string' && typeof saved.attempt.scopeVersion === 'string');
        for (const slot of ['start', 'manual'] as const) {
            const result = saved[slot];
            if (result === undefined) continue;
            requireValue(result?.schemaVersion === 1 && result.meetingId === mid && result.origin === slot);
            const { seal, fingerprint, ...data } = result;
            requireValue(fingerprint === hash(data) && typeof seal === 'string');
        }
        return saved;
    }

    function current(mid: string, record = load(mid)) {
        const meeting = context.meetings.get(mid);
        requireValue(meeting);
        if (terminal(meeting.status)) ports.verify(mid);
        const target = destination(context.jira?.projectId?.(mid));
        function checked(slot: Slot) {
            const result = record[slot];
            if (!result || result.scopeVersion !== target.scope.scopeVersion) return;
            requireValue(result.meetingCreatedAt === meeting!.createdAt &&
                result.seal === sign(target.key, ['snapshot', result.fingerprint]));
            return result;
        }
        const start = checked('start'), manual = checked('manual');
        const result = record.selected === 'start' ? start : record.selected === 'manual' ? manual : undefined;
        const selected = result?.origin;
        const attempt = record.attempt?.scopeVersion === target.scope.scopeVersion ? record.attempt : undefined;
        const formVersion = sign(reviewKey, [mid, meeting.createdAt, meeting.status, target.formVersion, hash(record)]);
        const describe = (s?: AdditionalSnapshot) => s && ({
            count: s.issues.length, status: s.status, reasons: s.reasons, receivedAt: s.receivedAt,
            mode: s.mode, fingerprint: s.fingerprint, summary: s.summary, insights: s.insights,
        });
        function savedFilter(slot: Slot, filter?: SavedFilter) {
            if (filter?.config?.scopeVersion === target.scope.scopeVersion &&
                filter.seal === sign(target.key, ['filter', mid, meeting!.createdAt, slot, filter.config]))
                return filter.config;
        }
        const interrupted = attempt?.status === 'Fetching' && !running.has(mid);
        const view = {
            ...target.scope, formVersion, projectForm: target.formVersion, selected, start: describe(start), manual: describe(manual),
            status: running.has(mid) ? 'Fetching' : interrupted ? 'Failed' : attempt?.status ?? 'Ready',
            error: interrupted ? 'Interrupted. No automatic retry.' : attempt?.error,
            issues: result && !record.deniedSnapshots?.includes(result.fingerprint) ? result.issues.map(issue => ({
                key: issue.key, summary: issue.summary, status: issue.status, description: issue.description,
                url: target.scope.site + '/browse/' + issue.key,
            })) : [],
            startFilter: savedFilter('start', record.startFilter),
            manualFilter: savedFilter('manual', record.manualFilter),
            canFetch: terminal(meeting.status) && !running.has(mid),
        };
        return { target, record, view, meeting, result };
    }

    // Independent of the optional delivery search. Only the host and the
    // Jira fetcher can attest to a card returned for this linked meeting.
    function meetingProof(mid: string): MeetingProof | undefined {
        try {
            if (lifetime.signal.aborted) return;
            const meeting = context.meetings.get(mid);
            if (!meeting) return;
            const { scope, key } = destination(context.jira?.projectId?.(mid));
            return { scope, seal: value => sign(key, ['jira-meeting/v1', scope, mid, meeting.createdAt, value]) };
        } catch { return; }
    }

    function read(mid: string, consumer: 'summary' | 'insights') {
        try {
            const record = load(mid);
            if (lifetime.signal.aborted || !record.selected) return;
            const { result } = current(mid, record);
            if (consumer === 'insights' && result && record.deniedSnapshots?.includes(result.fingerprint)) return;
            if (result?.[consumer]) return result;
        } catch { /* Optional data from an unavailable scope is never supplied. */ }
    }

    function writable(mid: string) {
        if (!ports.canWrite(mid)) throw new PluginRouteConflict('Check available storage and meeting access.');
    }
    function select(mid: string, value: RecordV1) {
        writable(mid);
        context.storage.write(additionalKey(mid), value);
        ports.invalidate(mid);
    }

    async function fetchIssues(mid: string, state: ReturnType<typeof current>, config: Selection,
        origin: Slot, external: AbortSignal, meetingStartedAt: string | null) {
        const { target, record, meeting } = state;
        requireValue(!running.has(mid) && (origin === 'manual' ? state.view.canFetch : !record.start && !record.attempt));
        const run = new AbortController();
        const deadlines = [external, lifetime.signal, run.signal, AbortSignal.timeout(20000)];
        if (context.stopping) deadlines.push(context.stopping);
        const signal = AbortSignal.any(deadlines);
        const attempt: Attempt = { origin, status: 'Fetching', id: randomUUID(), requestedAt: now(),
            scopeVersion: target.scope.scopeVersion, configurationVersion: hash(config) };
        const filter = { config, seal: sign(target.key, ['filter', mid, meeting.createdAt, origin, config]) };
        const previous = origin === 'start' ? { ...record, startFilter: filter } : record;
        const pending = { ...previous, attempt };
        function guard() {
            signal.throwIfAborted();
            target.session.assertCurrent();
            if (origin === 'manual') ports.verify(mid);
            const active = context.meetings.get(mid);
            requireValue(active?.createdAt === meeting.createdAt && (origin === 'manual' || active.status === 'recording') &&
                context.jira?.projectId?.(mid) === target.scope.localProjectId);
        }
        async function publish(value: RecordV1, check: () => void) {
            writable(mid);
            await ports.publish(mid, value, () => {
                writable(mid);
                check();
            });
            ports.invalidate(mid);
        }
        // Failed and interrupted recordings do not publish meeting.completed.
        const watch = origin === 'start' ? setInterval(() => {
            try { if (context.meetings.get(mid)?.status !== 'recording') run.abort(); }
            catch { run.abort(); }
        }, 250) : undefined;
        running.set(mid, run);
        ports.activity(mid, true);
        try {
            await publish(pending, () => requireValue(hash(load(mid)) === hash(record)));
            guard();
            const requestedAt = now();
            const data = await collect(transport, target.connection, target.link, config, signal, guard);
            if (origin === 'manual' && record.manual && data.reasons.includes('incomplete page'))
                throw new PluginRouteConflict('Could not load all additional issues. The previous list was kept.');
            const content = { schemaVersion: 1 as const, meetingId: mid, meetingCreatedAt: meeting.createdAt, origin,
                ...target.scope, meetingStartedAt, mode: config.mode, configurationVersion: attempt.configurationVersion,
                summary: config.summary, insights: config.insights, requestedAt, receivedAt: now(), ...data };
            const fingerprint = hash(content);
            const snapshot: AdditionalSnapshot = { ...content, fingerprint, seal: sign(target.key, ['snapshot', fingerprint]) };
            guard();
            requireValue(load(mid).attempt?.id === attempt.id);
            await publish({ ...previous, [origin]: snapshot, selected: origin,
                ...(origin === 'manual' && { manualFilter: filter }), attempt: { ...attempt, status: data.status } }, () => {
                guard();
                requireValue(hash(load(mid)) === hash(pending));
            });
        } catch (error) {
            const message = signal.aborted ? 'Cancelled or timed out. No automatic retry.' :
                error instanceof PluginRouteConflict ? error.message : 'Could not save Jira context. Check access and storage.';
            if (load(mid).attempt?.id === attempt.id) {
                const denied = error instanceof AdditionalAccessDenied
                    ? { deniedSnapshots: [record.start, record.manual].flatMap(s => s ? [s.fingerprint] : []) } : {};
                await publish({ ...previous, ...denied, attempt: { ...attempt, status: 'Failed', error: message } },
                    () => requireValue(hash(load(mid)) === hash(pending)));
            }
            throw new PluginRouteConflict(message);
        } finally {
            clearInterval(watch);
            running.delete(mid);
            ports.activity(mid, false);
        }
    }

    function event({ type, meetingId: mid, occurredAt }: PluginEvent, config?: unknown) {
        if (type === 'meeting.created') {
            planned = config ? { mid, config: structuredClone(config) } : undefined;
        } else if (type === 'meeting.completed') {
            running.get(mid)?.abort();
            if (planned?.mid === mid) planned = undefined;
        } else if (type === 'meeting.started' && planned?.mid === mid) {
            const input = planned.config;
            planned = undefined;
            const signal = lifetime.signal;
            setImmediate(async () => {
                if (signal.aborted || context.stopping?.aborted) return;
                try {
                    const state = current(mid);
                    let value: Selection;
                    try { value = selection(input, state.target.scope.scopeVersion, state.target.connection); }
                    catch {
                        // Reject a changed destination before any transport. Only a safe attempt is kept.
                        if (state.record.attempt || state.record.start) return;
                        ports.activity(mid, true);
                        try {
                            writable(mid);
                            await ports.publish(mid, { ...state.record, attempt: {
                                id: randomUUID(), origin: 'start', status: 'Failed', requestedAt: now(),
                                configurationVersion: hash(input), scopeVersion: state.target.scope.scopeVersion,
                                error: 'Review the schedule filter, connection and linked Jira project.',
                            } }, () => {
                                writable(mid);
                                requireValue(hash(load(mid)) === hash(state.record));
                            });
                        } finally { ports.activity(mid, false); }
                        return;
                    }
                    await fetchIssues(mid, state, value, 'start', signal, occurredAt);
                } catch { context.log('operation-failed'); }
            });
        }
    }

    type Input = { action?: string; formVersion?: string; config?: unknown; review?: string; selected?: Slot };
    const routes: PluginRoute[] = [
        { scope: 'project', path: 'additional-options', method: 'GET', handle(_, id) {
            const { scope, formVersion } = destination(id);
            return { ...scope, formVersion };
        } },
        { scope: 'project', path: 'additional-options', method: 'POST', timeoutMs: 25000, async handle(_, id, signal, raw) {
            const { action, config, formVersion } = raw as Input;
            const { scope, session, link, connection, formVersion: version } = destination(id);
            if (action === 'validate') return selection(config, scope.scopeVersion, connection);
            requireValue(formVersion === version);
            if (action === 'statuses') {
                const project = await session.project(signal);
                requireValue(project.key === link.key);
                const types = await session.statuses(signal);
                const statuses = new Map<string, { id: string; name: string; issueTypes: string[] }>();
                for (const type of types) for (const { id, name } of type.statuses) {
                    const status = statuses.get(id) ?? { id, name, issueTypes: [] };
                    if (!status.issueTypes.includes(type.name)) status.issueTypes.push(type.name);
                    statuses.set(id, status);
                }
                return { statuses: [...statuses.values()] };
            }
            requireValue(action === 'check');
            const value = selection(config, scope.scopeVersion, connection);
            const result = await collect(transport, connection, link, value, signal, session.assertCurrent, true);
            return { matches: !!result.issues.length, warnings: result.reasons };
        } },
        { path: 'additional', handle(_, mid) { return current(mid).view; } },
        { path: 'additional', method: 'POST', acceptsInput: true, timeoutMs: 25000, async handle(_, mid, signal, raw) {
            const { action, formVersion, config, review, selected } = raw as Input;
            const state = current(mid);
            const { target, view, record } = state;
            requireValue(view.canFetch);
            if (action === 'select') {
                requireValue(view.formVersion === formVersion && (selected === 'start' || selected === 'manual') && view[selected]);
                select(mid, { ...record, selected });
                return current(mid).view;
            }
            const value = selection(config, target.scope.scopeVersion, target.connection);
            const expected = sign(reviewKey, ['manual', view.formVersion, value]);
            if (action === 'review') {
                requireValue(view.formVersion === formVersion);
                return { review: expected, query: query(target.link.id, value) };
            }
            requireValue(action === 'fetch' && review === expected);
            await fetchIssues(mid, state, value, 'manual', signal, null);
            return current(mid).view;
        } },
    ];
    return {
        routes, read, meetingProof,
        activate(ctx: PluginContext) {
            context = ctx;
            lifetime = new AbortController();
            reviewKey = randomBytes(32);
            ports.register({ event, read, meetingProof });
        },
        deactivate() {
            lifetime.abort();
            planned = undefined;
            ports.register();
        },
    };
}
