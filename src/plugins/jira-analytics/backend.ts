import { AnalyticsError, JiraReadError, PluginRouteConflict, type Plugin, type ProjectPluginRoute } from '../../plugin-sdk';
import { AnalyticsJobs, type Dependencies, type JobInput } from './jobs';
import { manifest } from './manifest';
import { MAX_COMPLETION_STATUSES, isJiraId } from './model';
import { page, type QueryResult } from './query';
import { resolveSettings } from './settings';
import type { Binding, Preferences, SavedPreferences, StoredCatalog } from './storage';
import { criteria, current, cursor, fields, requireValid, revision, savedCriteria, timeRange, view, type Input, type MeetingInsights } from './views';

export type LocalIssueReader = (id: string, signal: AbortSignal) => Promise<{
    localProject: string; site: string; jiraProject: string; projectKey: string; connectionId: string; scopeRev: string;
    bindingRev: string; accessRev: string; snapshotRev: string; criteriaRev: string; checkedMs: number;
    linkedRevision?: string; denied: ReadonlySet<string>; issues: ReadonlyMap<string, string>; titles: ReadonlyMap<string, string>; assertCurrent(): void;
}>;

export interface AnalyticsPorts extends Dependencies {
    close(): Promise<void>;
    insights?: MeetingInsights;
    registerReader?(reader?: LocalIssueReader): void;
}
const groups = ['statuses', 'types', 'priorities', 'resolutions'] as const;
type Group = typeof groups[number];
const selectionKeys = ['action', 'key', 'bindingRevision', 'prefsRevision', 'catalogRevision', 'start', 'end'];

function project(b: Binding) {
    return { id: b.jiraProjectId, key: b.key, name: b.name, source: b.source };
}

function preferences(saved?: SavedPreferences) {
    if (!saved) return;
    const { identity, schemaVersion, revision, ...prefs } = saved;
    return prefs;
}

function checkCompletionLimit(ids?: readonly string[]) {
    if ((ids?.length ?? 0) > MAX_COMPLETION_STATUSES)
        throw new PluginRouteConflict('Select at most ' + MAX_COMPLETION_STATUSES + ' completion statuses.');
}

function defaults(catalog: StoredCatalog) {
    const { completionIds, cycleIds, period, completionSource } = resolveSettings({
        ...catalog, statusIdsByType: new Map(Object.entries(catalog.statusIdsByType)),
    });
    return { completionIds, cycleIds, period, completionSource };
}

function options(catalog: StoredCatalog, group: Group, offset?: number) {
    return { ...page<{ id: string | null; name: string }>(catalog[group], offset), partial: catalog.partial };
}

function safeProgress(p: ReturnType<AnalyticsJobs['progress']>) {
    if (!p) return;
    return { ...p, scanned: p.found, historiesLoaded: p.processed - p.excluded, issuesExcluded: p.excluded };
}

// The coordinator owns admission. This adapter only joins local records and translates HTTP DTOs.
class AnalyticsApi {
    readonly jobs: AnalyticsJobs;
    constructor(readonly ports: AnalyticsPorts) { this.jobs = new AnalyticsJobs(ports); }

    private idle(id: string) {
        if (this.jobs.progress(id)?.status === 'running') throw new AnalyticsError('busy');
    }

    readonly permissions: LocalIssueReader = async (id, signal) => {
        const scope = this.jobs.local(id);
        const { binding, state, preferences } = scope.storage.context('start');
        current(state && !state.checking && !state.restricted && state.scopeRevision === binding.scopeRevision);
        const stamp = scope.snapshotStamp?.();
        current(stamp);
        const assertCurrent = () => {
            const now = scope.storage.context('return');
            current(now.binding.revision === binding.revision && now.binding.scopeRevision === binding.scopeRevision &&
                now.state?.revision === state.revision && now.state.scopeRevision === binding.scopeRevision &&
                !now.state.checking && !now.state.restricted && now.state.grant === state.grant &&
                now.state.denied.length === state.denied.length && now.state.denied.every((v, i) => v === state.denied[i]) &&
                now.preferences?.revision === preferences?.revision && scope.snapshotStamp?.() === stamp);
        };
        const issues = new Map<string, string>(), titles = new Map<string, string>();
        let cursor: number | undefined;
        let snapshotRev: string | undefined;
        do {
            const result = await scope.query({ kind: 'permissions', cursor }, signal);
            assertCurrent();
            current(result.status === 'permissions' && result.version.accessRevision === state.revision &&
                result.version.bindingRevision === binding.revision);
            snapshotRev ??= result.version.snapshotRevision;
            current(snapshotRev === result.version.snapshotRevision);
            for (const { issueId, key, summary } of result.items) {
                issues.set(issueId, key);
                if (summary) titles.set(issueId, summary);
            }
            cursor = result.nextCursor;
            if (cursor === undefined) return {
                localProject: id, site: binding.site, jiraProject: binding.jiraProjectId, projectKey: binding.key,
                connectionId: binding.connectionId, scopeRev: binding.scopeRevision, bindingRev: binding.revision,
                accessRev: state.revision, snapshotRev, criteriaRev: criteria(id, result.version, preferences),
                checkedMs: result.checkedMs, issues, titles, linkedRevision: binding.linkedRevision, denied: new Set(state.denied), assertCurrent,
            };
        } while (true);
    };

    private async local(id: string, signal: AbortSignal) {
        const scope = this.jobs.local(id);
        const { binding, preferences: prefs, state } = scope.storage.context('start');
        let snapshot: Extract<QueryResult, { status: 'available' }> | undefined;
        let accessState = 'missing';
        let attempt = state?.attempt.status === 'running' ? { ...state.attempt, status: 'interrupted' } : state?.attempt;
        if (state?.restricted) accessState = 'restricted';
        else if (state?.checking) accessState = 'access-check-required';
        else {
            try {
                const result = await scope.query({ kind: 'state' }, signal);
                if (result.status === 'available') {
                    snapshot = result;
                    accessState = result.status;
                    attempt = result.attempt;
                }
            } catch (error) {
                if (!(error instanceof AnalyticsError) ||
                    !['access-check-required', 'restricted', 'corrupt', 'unsupported-schema', 'too-large'].includes(error.code))
                    throw error;
                accessState = error.code;
            }
        }
        // The worker slot can have queued this read behind another project or a publication.
        const now = scope.storage.context('return');
        current(now.binding.revision === binding.revision && now.preferences?.revision === prefs?.revision &&
            now.state?.revision === state?.revision);
        const catalog = !snapshot && !state?.restricted && !state?.checking ? this.jobs.confirmedCatalog(id) : undefined;
        const catalogRevision = 'catalog-' + revision(id, binding.revision, state?.revision, snapshot?.version.snapshotRevision,
            !!catalog, accessState);
        return { scope, binding, prefs, attempt, snapshot, catalog, catalogRevision, accessState,
            accessRevision: state?.revision };
    }

    private async state(id: string, signal: AbortSignal) {
        const { site, state, linkedProject, connectionId } = this.ports.reader.describe(id);
        const base = { configured: !!site, site, linkState: state, linkedProject };
        if (!site || state === 'invalid-link' || state === 'site-mismatch') return base;
        const setup = this.ports.setup(id);
        const b = setup.binding();
        const same = b && b.connectionId === connectionId && b.site === site;
        const valid = same && b.linkedRevision === linkedProject?.revision &&
            (b.source !== 'linked' || b.jiraProjectId === linkedProject?.id);
        const progress = safeProgress(this.jobs.progress(id));
        const result = { ...base, bindingRevision: b?.revision ?? null, binding: same ? project(b) : undefined,
            needsConfirmation: !valid, attempt: progress };
        if (progress?.status === 'running') return result;
        let draft;
        try { draft = this.jobs.draft(id); }
        catch (error) {
            // Unconfirmed previews expire on restart, connection change or reactivation.
            if (!(error instanceof AnalyticsError && error.code === 'stale') && !(error instanceof JiraReadError)) throw error;
        }
        if (draft) return { ...result, draftRevision: draft.revision, catalogRevision: draft.revision,
            verifiedProject: draft.project };
        const attempt = progress ?? this.discoveryAttempt(id, connectionId);
        if (!valid) return { ...result, attempt };
        const local = await this.local(id, signal);
        const { snapshot, prefs, catalogRevision, catalog, accessState } = local;
        return { ...result, accessState, ...(this.ports.insights?.enabled() && { insightsEnabled: true }),
            prefs: preferences(prefs), prefsRevision: prefs?.revision ?? null,
            catalogRevision, hasCatalog: !!catalog || !!snapshot, attempt: attempt ?? local.attempt,
            ...(snapshot && { lastSuccess: { savedAtMs: snapshot.savedAtMs }, coverage: snapshot.coverage,
                restrictedIssues: snapshot.restrictedIssues, snapshotRevision: snapshot.version.snapshotRevision,
                criteriaRevision: criteria(id, snapshot.version, prefs), savedCriteriaRevision: savedCriteria(id, snapshot, prefs) }) };
    }

    private discoveryAttempt(id: string, connectionId?: string) {
        const record = this.ports.setup(id).read() as { connectionId?: string; attempt?: Input } | undefined;
        const a = record?.attempt;
        if (!a || record?.connectionId !== connectionId) return;
        const status = a.status === 'running' ? 'interrupted' : a.status;
        if (status === 'failed' || status === 'cancelled' || status === 'interrupted')
            return { status, errorCode: a.error === 'access' || a.error === 'network' ? a.error : 'incomplete' };
    }

    private async directory(id: string, signal: AbortSignal, input: Input) {
        const group = (input.group ?? 'statuses') as Group;
        requireValid(groups.includes(group));
        const offset = cursor(input.cursor);
        requireValid(typeof input.revision === 'string');
        if (!input.revision.startsWith('catalog-')) {
            const draft = this.jobs.draft(id);
            current(draft && draft.revision === input.revision);
            return { ...options(draft.catalog, group, offset), defaults: defaults(draft.catalog),
                verifiedProject: draft.project, draftRevision: draft.revision, revision: draft.revision };
        }
        const local = await this.local(id, signal);
        current(input.revision === local.catalogRevision);
        return { ...await this.readPage(local, group, signal, offset), revision: local.catalogRevision,
            verifiedProject: project(local.binding), defaults: !local.prefs && local.catalog ? defaults(local.catalog) : undefined };
    }

    private async readPage(local: Awaited<ReturnType<AnalyticsApi['local']>>, group: Group, signal: AbortSignal, offset?: number) {
        if (local.catalog) return options(local.catalog, group, offset);
        current(local.snapshot);
        const data = await local.scope.query({ kind: 'catalog', version: local.snapshot.version, group, cursor: offset }, signal);
        current(data.status === 'catalog');
        return { items: data.items, nextCursor: data.nextCursor, partial: data.partial };
    }

    private bind(id: string, input: Input) {
        fields(input, ['draftRevision', 'expectedBindingRevision', 'confirmedProjectId']);
        const { draftRevision, expectedBindingRevision, confirmedProjectId } = input;
        requireValid(typeof draftRevision === 'string' && isJiraId(confirmedProjectId));
        current(expectedBindingRevision === (this.ports.setup(id).binding()?.revision ?? null));
        const draft = this.jobs.draft(id);
        current(draft);
        const binding = this.jobs.confirm(id, draftRevision, confirmedProjectId);
        const storage = this.jobs.local(id).storage;
        if (!storage.preferences()) {
            const { period, completionIds, cycleIds } = defaults(draft.catalog);
            storage.savePreferences({ initialized: true, period, completionIds, cycleIds,
                priorityColors: draft.catalog.priorityColors, panelOpen: false, groups: {} });
        }
        return { binding: project(binding), bindingRevision: binding.revision };
    }

    private async save(id: string, signal: AbortSignal, input: Input) {
        fields(input, ['expectedRevision', 'catalogRevision', 'patch']);
        const { patch } = input;
        fields(patch, ['period', 'completionIds', 'cycleIds', 'types', 'priorities', 'excludedResolutionIds',
            'visiblePercentiles', 'panelOpen', 'groups']);
        requireValid(Object.keys(patch).length > 0);
        const local = await this.local(id, signal);
        current(input.expectedRevision === (local.prefs?.revision ?? null) && input.catalogRevision === local.catalogRevision);
        for (const group of groups) {
            const keys = group === 'statuses' ? ['completionIds','cycleIds'] :
                [group === 'resolutions' ? 'excludedResolutionIds' : group];
            if (!keys.some(key => Object.hasOwn(patch, key))) continue;
            const allowed = new Set<string | null>();
            let offset: number | undefined;
            do {
                const data = await this.readPage(local, group, signal, offset);
                for (const item of data.items) allowed.add(item.id);
                offset = data.nextCursor;
            } while (offset !== undefined);
            if (group === 'resolutions') allowed.add(null);
            for (const key of keys) {
                const choice = patch[key];
                if (choice === undefined) continue;
                if (group === 'statuses' && typeof choice === 'string') {
                    // A fixed-width bitset in catalog order keeps large checkbox selections below the body limit.
                    requireValid(/^[01]+$/.test(choice) && choice.length === allowed.size);
                    patch[key] = [...allowed].filter((_, i) => choice[i] === '1');
                }
                const checkIds = (ids: unknown) => requireValid(Array.isArray(ids) && ids.every(v => allowed.has(v)));
                if (group === 'types' || group === 'priorities') {
                    fields(choice, ['mode', 'ids', 'include', 'exclude']);
                    for (const list of [choice.ids, choice.include, choice.exclude]) if (list !== undefined) checkIds(list);
                } else checkIds(patch[key]);
            }
        }
        this.idle(id);
        signal.throwIfAborted();
        const { storage } = local.scope;
        const now = storage.context('return');
        current(now.binding.revision === local.binding.revision && now.state?.revision === local.accessRevision);
        const updated = { priorityColors: local.catalog?.priorityColors ?? {}, panelOpen: false,
            groups: {}, ...preferences(local.prefs), ...patch, initialized: true } as Preferences;
        checkCompletionLimit(updated.completionIds);
        const saved = storage.savePreferences(updated, local.prefs?.revision);
        return { prefs: preferences(saved), prefsRevision: saved.revision };
    }

    private async operation(id: string, signal: AbortSignal, input: Input, post?: string) {
        this.idle(id);
        const action = post ?? input.action;
        requireValid((action === 'discover' || action === 'sync') && (!post || input.action === post));
        const keys = action === 'discover' ? ['key'] : ['start','end','bindingRevision','prefsRevision','catalogRevision'];
        fields(input, ['action', ...keys, ...(post ? ['formVersion'] : [])]);
        let job: JobInput;
        let binding: Binding | undefined;
        if (action === 'discover') {
            requireValid(typeof input.key === 'string' || input.key === undefined && this.ports.reader.describe(id).linkedProject);
            job = { action, key: input.key };
        } else {
            const local = await this.local(id, signal);
            binding = local.binding;
            current(binding.revision === input.bindingRevision && local.prefs && local.prefs.revision === input.prefsRevision &&
                local.catalogRevision === input.catalogRevision);
            const { completionIds, cycleIds } = local.prefs;
            checkCompletionLimit(completionIds);
            requireValid(completionIds?.length && cycleIds?.some(v => !completionIds.includes(v)));
            job = { action: local.accessState === 'missing' ? 'load' : 'refresh', range: timeRange(input) };
        }
        if (post) {
            current(typeof input.formVersion === 'string');
            const { runId } = this.jobs.start(id, job, input.formVersion, signal);
            return { runId, status: 'running' };
        }
        const preview = this.jobs.prepare(id, job);
        return { destination: { site: preview.site, project: binding ? project(binding) : preview.project },
            source: binding?.source ?? (input.key ? 'key' : 'linked'), range: preview.range,
            completionIds: preview.completionIds, formVersion: preview.formVersion };
    }

    handle(path: string, id: string, signal: AbortSignal, input: Input) {
        switch (path) {
            case 'state': return this.state(id, signal);
            case 'progress': {
                requireValid(typeof input.runId === 'string');
                const progress = this.jobs.progress(id, input.runId);
                current(progress && progress.runId === input.runId);
                return safeProgress(progress);
            }
            case 'catalog': return this.directory(id, signal, input);
            case 'binding': return this.bind(id, input);
            case 'preferences': return this.save(id, signal, input);
            case 'form': return this.operation(id, signal, input);
            case 'discover': case 'sync': return this.operation(id, signal, input, path);
            case 'points': case 'issue': case 'meeting-insights':
                return view(this.jobs, id, signal, input, path, this.ports.insights);
        }
    }
}

export function createJiraAnalytics(factory?: () => AnalyticsPorts): Plugin {
    let api: AnalyticsApi | undefined;
    function route(method: ProjectPluginRoute['method'], path: string, queryKeys?: string[]): ProjectPluginRoute {
        return { scope: 'project', method, path, timeoutMs: 30000, ...(queryKeys && { queryKeys }),
            async handle(_, id, signal, input) {
                if (!api) throw new PluginRouteConflict('Jira Analytics is unavailable.');
                try {
                    const value = input ?? {};
                    if (method === 'GET') fields(value, queryKeys ?? []);
                    const result = await api.handle(path, id, signal, value as Input);
                    if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) throw new AnalyticsError('too-large');
                    return result;
                } catch (error) {
                    if (error instanceof JiraReadError || error instanceof AnalyticsError)
                        throw new PluginRouteConflict(error.code === 'busy' ? 'Synchronization in progress.' :
                            error.code === 'too-large' ? 'Select a shorter date range.' :
                            error.code === 'restricted' ? 'Insufficient permissions.' :
                            'Local data or settings changed. Reload Analytics and review your selection.');
                    throw error;
                }
            } };
    }
    return {
        manifest,
        activate() {
            if (!api && factory && manifest.id === 'jira-analytics' && manifest.capabilities.includes('jira:read-project')) {
                api = new AnalyticsApi(factory());
                api.ports.registerReader?.(api.permissions);
            }
        },
        async deactivate() {
            const old = api;
            api = undefined;
            if (!old) return;
            old.ports.registerReader?.();
            try { await old.jobs.shutdown(); }
            finally { await old.ports.close(); }
        },
        routes: [
            route('GET', 'state'), route('GET', 'form', selectionKeys), route('POST', 'discover'),
            route('GET', 'catalog', ['revision','group','cursor']), route('PUT', 'binding'), route('PUT', 'preferences'),
            route('POST', 'sync'), route('GET', 'progress', ['runId']),
            route('GET', 'points', ['start','end','criteriaRevision','snapshotRevision','cursor']),
            route('GET', 'meeting-insights', ['issueId','criteriaRevision','snapshotRevision','insightsRevision','cursor']),
            route('GET', 'issue', ['issueId','criteriaRevision','snapshotRevision','view','cursor']),
        ],
    };
}
