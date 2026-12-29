import { AnalyticsError, type AnalyticsFailure, type AnalyticsRecords, type AnalyticsSnapshotStore,
    type JiraProjectSelection } from '../../plugin-sdk';
import type { JiraCatalog } from './catalog';
import type { CoverageFragment } from './coverage';
import { reconstructHistory } from './history';
import { MAX_COMPLETION_STATUSES, classifyIssueType, isJiraId, isTimestamp, type AnalyticsPreferences, type StatusTransition } from './model';

export interface Identity {
    maProjectId: string;
    connectionId: string;
    jiraProjectId: string;
    site: string;
}
export interface Binding extends Identity {
    schemaVersion: 1;
    source: 'linked' | 'analytics';
    linkedRevision?: string;
    key: string;
    name: string;
    revision: string;
    // Survives renames, changes on switching away and back.
    scopeRevision: string;
}

export function selection(binding: Binding): JiraProjectSelection {
    const { source, jiraProjectId: id, key, revision, linkedRevision } = binding;
    return source === 'linked' ? { source, id, revision: linkedRevision! } : { source, id, key, revision };
}

export interface Preferences extends AnalyticsPreferences {
    initialized: boolean;
    priorityColors: Readonly<Record<string, string>>;
    panelOpen: boolean;
    groups: Partial<Record<'completion' | 'cycle' | 'types' | 'priorities' | 'resolutions' | 'percentiles', boolean>>;
}
export type SavedPreferences = Preferences & { schemaVersion: 1; revision: string; identity: Identity };

const failures = ['network', 'access', 'incomplete', 'cancelled', 'no-space', 'too-large', 'write-failed',
    'durability-uncertain'] as const;
export type Failure = typeof failures[number];
interface Attempt {
    runId: string;
    startedMs: number;
    finishedMs?: number;
    status: 'running' | 'failed' | 'cancelled' | 'succeeded';
    error?: Failure;
}
export interface AccessState {
    schemaVersion: 1;
    identity: Identity;
    revision: string;
    scopeRevision: string;
    grant: string;
    checking: boolean;
    restricted: boolean;
    denied: string[];
    attempt: Attempt;
}

export interface StoredIssue {
    issueId: string;
    key: string;
    projectId: string;
    summary: string;
    typeId: string;
    priorityId?: string | null;
    resolutionId?: string | null;
    currentStatusId: string;
    createdMs: number;
    updatedMs: number;
    initialStatusId: string;
    events: readonly StatusTransition[];
}

export type StoredCatalog = Omit<JiraCatalog, 'statusIdsByType'> & {
    statusIdsByType: Record<string, readonly string[]>;
};
export interface Snapshot {
    schemaVersion: 1;
    identity: Identity;
    revision: string;
    runId: string;
    sourceRevision: string;
    credentialTag: string;
    grant: string;
    savedAtMs: number;
    coverage: CoverageFragment & {
        fetchedAtMs: number;
        candidates: number;
        excluded: Partial<Record<'departed' | 'unverified-issue-type' | 'incomplete-issue-history', number>>;
    };
    catalog: StoredCatalog;
    issues: readonly StoredIssue[];
}

function check(ok: unknown, code: AnalyticsFailure = 'corrupt'): asserts ok {
    if (!ok) throw new AnalyticsError(code);
}
function record(value: object) {
    check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype);
}
function only(value: object, fields: string[]) {
    record(value);
    check(Object.keys(value).every(key => fields.includes(key)));
}
function token(value: string) {
    return typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
}
function digest(value: string) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function label(value: string, limit = 255) {
    return typeof value === 'string' && value.length <= limit;
}
function ids(values: readonly unknown[], nullable = false) {
    check(Array.isArray(values) && values.every(id => isJiraId(id) || (nullable && id === null))
        && new Set(values).size === values.length);
}
function colors(values: Readonly<Record<string, string>>) {
    record(values);
    check(Object.entries(values).every(([id, color]) => isJiraId(id) && typeof color === 'string' && /^#[\da-f]{6}$/i.test(color)));
}
function same(a: Identity, b: Identity) {
    return a.maProjectId === b.maProjectId && a.connectionId === b.connectionId &&
        a.jiraProjectId === b.jiraProjectId && a.site === b.site;
}
export function validateIdentity(value: Identity) {
    only(value, ['maProjectId', 'connectionId', 'jiraProjectId', 'site']);
    check(typeof value.maProjectId === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(value.maProjectId) &&
        digest(value.connectionId) && isJiraId(value.jiraProjectId) && label(value.site, 85) &&
        /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/.test(value.site));
}
function validateBinding(b: Binding) {
    only(b, ['schemaVersion', 'source', 'linkedRevision', 'key', 'name', 'revision', 'scopeRevision',
        'maProjectId', 'connectionId', 'jiraProjectId', 'site']);
    const { maProjectId, connectionId, jiraProjectId, site } = b;
    validateIdentity({ maProjectId, connectionId, jiraProjectId, site });
    check(b.schemaVersion === 1 && token(b.revision) && token(b.scopeRevision) && label(b.name)
        && label(b.key, 128) && /^[A-Z][A-Z0-9_]*$/.test(b.key)
        && (b.source === 'linked' ? token(b.linkedRevision!) : b.source === 'analytics' &&
            (b.linkedRevision === undefined || token(b.linkedRevision))));
}

function validatePreferences(p: SavedPreferences) {
    only(p, ['schemaVersion', 'identity', 'revision', 'initialized', 'period', 'completionIds', 'cycleIds',
        'types', 'priorities', 'excludedResolutionIds', 'visiblePercentiles', 'priorityColors', 'panelOpen', 'groups']);
    check(p.schemaVersion === 1 && token(p.revision) && typeof p.initialized === 'boolean' && typeof p.panelOpen === 'boolean');
    colors(p.priorityColors);
    only(p.groups, ['completion', 'cycle', 'types', 'priorities', 'resolutions', 'percentiles']);
    check(Object.values(p.groups).every(value => typeof value === 'boolean'));
    if (p.completionIds !== undefined) ids(p.completionIds);
    if (p.cycleIds !== undefined) ids(p.cycleIds);
    if (p.excludedResolutionIds !== undefined) ids(p.excludedResolutionIds, true);
    if (p.visiblePercentiles !== undefined) check(Array.isArray(p.visiblePercentiles) &&
        p.visiblePercentiles.every(n => [30, 50, 70, 85, 95, 98].includes(n)));
    for (const [option, nullable] of [[p.types, false], [p.priorities, true]] as const) {
        if (option === undefined) continue;
        if (option.mode === 'explicit') {
            only(option, ['mode', 'ids']);
            ids(option.ids, nullable);
        } else {
            only(option, ['mode', 'include', 'exclude']);
            check(option.mode === 'defaults');
            if (option.include !== undefined) ids(option.include, nullable);
            if (option.exclude !== undefined) ids(option.exclude, nullable);
        }
    }
    const period = p.period;
    if (period !== undefined) {
        if (period.preset === 'custom') {
            only(period, ['preset', 'startDate', 'endDate']);
            for (const date of [period.startDate, period.endDate])
                check(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date) && new Date(date).toISOString().startsWith(date));
            check(period.startDate <= period.endDate);
        } else {
            only(period, ['preset']);
            check(['last-30-days', 'last-3-months', 'last-6-months', 'last-12-months'].includes(period.preset));
        }
    }
}

function validateState(s: AccessState) {
    only(s, ['schemaVersion', 'identity', 'revision', 'scopeRevision', 'grant', 'checking', 'restricted', 'denied', 'attempt']);
    check(s.schemaVersion === 1 && token(s.revision) && token(s.scopeRevision) && token(s.grant) &&
        typeof s.checking === 'boolean' && typeof s.restricted === 'boolean');
    ids(s.denied);
    const a = s.attempt;
    only(a, ['runId', 'startedMs', 'finishedMs', 'status', 'error']);
    check(token(a.runId) && isTimestamp(a.startedMs) && ['running', 'failed', 'cancelled', 'succeeded'].includes(a.status)
        && (a.status === 'running' ? a.finishedMs === undefined : isTimestamp(a.finishedMs!))
        && (a.error === undefined || failures.includes(a.error)));
}

function verified<T>(code: AnalyticsFailure, fn: () => T): T {
    try { return fn(); }
    catch { throw new AnalyticsError(code); }
}

export function readBinding(maProjectId: string, read: () => unknown) {
    return verified('invalid-binding', () => {
        const b = read() as Binding | undefined;
        if (b !== undefined) {
            validateBinding(b);
            check(b.maProjectId === maProjectId);
        }
        return b;
    });
}

function readRecord<T extends { identity: Identity }>(identity: Identity, records: AnalyticsRecords,
    key: 'prefs' | 'state', validate: (value: T) => void) {
    return verified(key === 'prefs' ? 'invalid-preferences' : 'invalid-state', () => {
        const value = records.read(key) as T | undefined;
        if (value !== undefined) {
            validateIdentity(value.identity);
            check(same(value.identity, identity));
            validate(value);
        }
        return value;
    });
}

// Revocations remain relevant without a current binding or an active chart.
export function readRestrictions(identity: Identity, records: AnalyticsRecords) {
    return readRecord(identity, records, 'state', validateState);
}

export type Admission = (phase: 'start' | 'publish' | 'return') => void;

/** Small, single-writer operations. A marker must be durable before any external access check. */
export class AnalyticsStorage {
    private live?: { runId: string; bindingRevision: string; preferencesRevision?: string };
    constructor(private records: AnalyticsRecords, readonly identity: Identity, private assertCurrent: Admission) {
        validateIdentity(identity);
        this.identity = Object.freeze({ ...identity });
    }
    binding(phase: Parameters<Admission>[0] = 'start') {
        this.assertCurrent(phase);
        return readBinding(this.identity.maProjectId, () => this.records.read('binding'));
    }
    activeBinding(phase: Parameters<Admission>[0] = 'start') {
        const binding = this.binding(phase);
        check(binding && same(binding, this.identity), 'namespace-mismatch');
        return binding;
    }
    saveBinding(input: Pick<Binding, 'source' | 'key' | 'name' | 'linkedRevision'>, expected?: string) {
        const previous = this.binding();
        check(previous?.revision === expected, 'stale');
        const b: Binding = { ...input, ...this.identity, schemaVersion: 1, revision: crypto.randomUUID(),
            scopeRevision: previous && same(previous, this.identity) ? previous.scopeRevision :
                // First activation shares the pre-existing linked meeting archive.
                // Returning to a different binding must still rotate the Analytics grant.
                !previous && input.source === 'linked' ? input.linkedRevision! : crypto.randomUUID() };
        verified('invalid-binding', () => validateBinding(b));
        this.assertCurrent('start');
        this.records.write('binding', b);
        return b;
    }
    preferences() {
        this.activeBinding();
        return readRecord(this.identity, this.records, 'prefs', validatePreferences);
    }
    savePreferences(input: Preferences, expected?: string) {
        check(this.preferences()?.revision === expected, 'stale');
        const p: SavedPreferences = { ...input, identity: this.identity, schemaVersion: 1, revision: crypto.randomUUID() };
        check((p.completionIds?.length ?? 0) <= MAX_COMPLETION_STATUSES, 'invalid-preferences');
        verified('invalid-preferences', () => validatePreferences(p));
        this.assertCurrent('start');
        this.records.write('prefs', p);
        return p;
    }
    state() {
        this.activeBinding();
        return readRestrictions(this.identity, this.records);
    }
    private persist(s: AccessState) {
        s.revision = crypto.randomUUID();
        verified('invalid-state', () => validateState(s));
        // Reserve room for metadata even with the longest IDs.
        if (s.denied.reduce((bytes, id) => bytes + id.length + 3, 0) > 1020 * 1024) {
            s.restricted = true;
            s.grant = crypto.randomUUID();
            s.denied = [];
        }
        try {
            this.assertCurrent('start');
            this.records.write('state', s);
        } catch (error) {
            // A failed denial must never be followed by clearing that run's marker.
            this.live = undefined;
            throw error;
        }
        return s;
    }
    begin(runId: string, repairDamagedState = false, startedMs = Date.now()) {
        const { scopeRevision, revision } = this.activeBinding();
        let old;
        try { old = readRestrictions(this.identity, this.records); }
        catch (error) {
            if (!repairDamagedState || !(error instanceof AnalyticsError && error.code === 'invalid-state')) throw error;
        }
        check(token(runId) && old?.attempt.runId !== runId, 'stale');
        // A missing state, an interrupted check or returning to an old binding cannot authorize old bytes.
        const grant = old && !old.checking && old.scopeRevision === scopeRevision ? old.grant : crypto.randomUUID();
        const preferencesRevision = readRecord(this.identity, this.records, 'prefs', validatePreferences)?.revision;
        const started = this.persist({ schemaVersion: 1, identity: this.identity, scopeRevision, revision: '',
            grant, checking: true,
            restricted: old?.restricted ?? false, denied: old?.denied ?? [],
            attempt: { runId, startedMs, status: 'running' } });
        this.live = { runId, bindingRevision: revision, preferencesRevision };
        return started;
    }
    context(phase: Parameters<Admission>[0], runId?: string) {
        const binding = this.activeBinding(phase);
        const preferences = readRecord(this.identity, this.records, 'prefs', validatePreferences);
        const state = runId === undefined ? readRestrictions(this.identity, this.records) : this.current(runId, binding);
        if (runId !== undefined) check(this.live?.preferencesRevision === preferences?.revision, 'stale');
        return { binding, preferences, state };
    }
    private current(runId: string, binding = this.activeBinding()) {
        check(this.live?.runId === runId && this.live.bindingRevision === binding.revision, 'stale');
        const s = readRestrictions(this.identity, this.records);
        check(s && s.scopeRevision === binding.scopeRevision &&
            s.attempt.runId === runId && s.attempt.status === 'running', 'stale');
        return s;
    }
    invalidateSnapshot(runId: string) {
        const s = this.current(runId);
        check(s.checking, 'stale');
        s.grant = crypto.randomUUID();
        this.persist(s);
    }
    restrict(runId: string, denied: readonly string[] | 'project') {
        const s = this.current(runId);
        check(s.checking, 'stale');
        if (denied === 'project') s.restricted = true;
        else s.denied = [...new Set([...s.denied, ...denied])];
        return this.persist(s);
    }
    finishCheck(runId: string, outcome: 'temporary' | 'project-denied' | 'preserve' | { projectVerified: true; restoredIds: readonly string[] }) {
        const s = this.current(runId);
        check(s.checking, 'stale');
        if (outcome === 'temporary' || outcome === 'project-denied') {
            if (outcome === 'project-denied') s.restricted = true;
            s.attempt = { ...s.attempt, status: 'failed', error: s.restricted ? 'access' : 'network', finishedMs: Date.now() };
        } else if (outcome !== 'preserve') {
            check(outcome.projectVerified === true, 'restricted');
            ids(outcome.restoredIds);
            const restored = new Set(outcome.restoredIds);
            s.denied = s.denied.filter(id => !restored.has(id));
            s.restricted = false;
        }
        // Persist the restrictions before clearing the durable marker.
        this.persist(s);
        s.checking = false;
        return this.persist(s);
    }
    finish(runId: string, error?: Failure) {
        const s = this.current(runId);
        check(!s.checking || error !== undefined, 'access-check-required');
        s.attempt = { ...s.attempt, finishedMs: Date.now(), status: error === 'cancelled' ? 'cancelled' :
            error ? 'failed' : 'succeeded', ...(error && { error }) };
        return this.persist(s);
    }
}

export function restore(issue: StoredIssue, catalogType: JiraCatalog['types'][number], asOfMs: number) {
    const { issueId: id, projectId, key, summary, createdMs, updatedMs, currentStatusId, priorityId, resolutionId } = issue;
    return reconstructHistory({ asOfMs, issue: { id, key, projectId, summary, createdMs, updatedMs,
        type: catalogType, status: { id: currentStatusId, name: '' },
        priority: priorityId == null ? priorityId : { id: priorityId, name: '' },
        resolution: resolutionId == null ? resolutionId : { id: resolutionId, name: '' } } },
        { events: issue.events, complete: true });
}

export function validateCatalog(c: StoredCatalog) {
    only(c, ['types', 'statuses', 'priorities', 'resolutions', 'statusIdsByType', 'verifiedStatusOrder', 'priorityColors', 'partial']);
    check(typeof c.partial === 'boolean');
    colors(c.priorityColors);
    const named = ['id', 'name', 'source'];
    const validColor = (value: string) => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
    for (const list of [c.types, c.statuses, c.priorities, c.resolutions]) {
        check(Array.isArray(list));
        ids(list.map(item => item.id), list === c.priorities);
        for (const item of list) {
            check(label(item.name, 512));
            if (item.id !== null) check(['jira', 'observed', 'historical', 'saved'].includes(item.source));
        }
    }
    for (const type of c.types) {
        const inferred = classifyIssueType(type);
        // A complete project level-one directory can confirm a standard type without a numeric level.
        const classified = type.kind === inferred || inferred === 'epic-unknown' && type.kind === 'standard';
        only(type, [...named, 'subtask', 'hierarchyLevel', 'kind']);
        check((type.subtask === undefined || type.subtask === false) &&
            (type.hierarchyLevel === undefined || Number.isSafeInteger(type.hierarchyLevel) && type.hierarchyLevel >= 0) &&
            classified);
    }
    for (const status of c.statuses) {
        only(status, [...named, 'category']);
        if (status.category !== undefined) {
            only(status.category, ['id', 'name', 'key']);
            check(isJiraId(status.category.id) && label(status.category.name) && label(status.category.key));
        }
    }
    for (const priority of c.priorities) {
        check(validColor(priority.color));
        if (priority.id === null) only(priority, ['id', 'name', 'color']);
        else {
            only(priority, [...named, 'color', 'statusColor']);
            check(c.priorityColors[priority.id] === priority.color &&
                (priority.statusColor === undefined || validColor(priority.statusColor)));
        }
    }
    for (const resolution of c.resolutions) only(resolution, named);
    const types = new Map(c.types.map(t => [t.id, t]));
    const statuses = new Set(c.statuses.map(s => s.id));
    record(c.statusIdsByType);
    for (const [typeId, values] of Object.entries(c.statusIdsByType)) {
        ids(values);
        check(types.has(typeId) && values.every(id => statuses.has(id)));
    }
    if (c.verifiedStatusOrder !== undefined) {
        ids(c.verifiedStatusOrder);
        check(c.verifiedStatusOrder.every(id => statuses.has(id)));
    }
    return { types, statuses, priorities: new Set(c.priorities.map(p => p.id)), resolutions: new Set(c.resolutions.map(r => r.id)) };
}

function validateSnapshot(s: Snapshot, identity: Identity) {
    record(s);
    check(Number.isSafeInteger(s.schemaVersion));
    check(s.schemaVersion === 1, 'unsupported-schema');
    only(s, ['schemaVersion', 'identity', 'revision', 'runId', 'sourceRevision', 'credentialTag', 'grant',
        'savedAtMs', 'coverage', 'catalog', 'issues']);
    validateIdentity(s.identity);
    check(same(s.identity, identity), 'namespace-mismatch');
    check([s.revision, s.runId, s.sourceRevision, s.grant].every(token) && digest(s.credentialTag) && isTimestamp(s.savedAtMs));
    const c = s.coverage;
    only(c, ['startMs', 'endMs', 'statusIds', 'queryVersion', 'complete', 'checkedAtMs', 'fetchedAtMs', 'candidates', 'excluded']);
    check(c.complete === true && token(c.queryVersion) && [c.startMs, c.endMs, c.checkedAtMs, c.fetchedAtMs].every(isTimestamp)
        && c.startMs < c.endMs && c.startMs < c.checkedAtMs && c.checkedAtMs <= c.fetchedAtMs && c.fetchedAtMs <= s.savedAtMs);
    ids(c.statusIds);
    check(c.statusIds.length > 0);
    only(c.excluded, ['departed', 'unverified-issue-type', 'incomplete-issue-history']);
    const counts = Object.values(c.excluded);
    check(Array.isArray(s.issues) && Number.isSafeInteger(c.candidates) && counts.every(n => Number.isSafeInteger(n) && n >= 0)
        && c.candidates === counts.reduce((sum, n) => sum + n, s.issues.length));
    const { types, statuses, priorities, resolutions } = validateCatalog(s.catalog);
    const seen = new Set<string>();
    for (const issue of s.issues) {
        only(issue, ['issueId', 'projectId', 'key', 'summary', 'typeId', 'priorityId', 'resolutionId', 'currentStatusId',
            'initialStatusId', 'createdMs', 'updatedMs', 'events']);
        check(issue.projectId === identity.jiraProjectId, 'namespace-mismatch');
        const type = types.get(issue.typeId);
        check(type && !seen.has(issue.issueId) && label(issue.summary, 1000) && label(issue.key, 161) &&
            /^[A-Z][A-Z0-9_]{0,127}-[1-9]\d{0,31}$/.test(issue.key) && statuses.has(issue.currentStatusId) &&
            (issue.priorityId == null || priorities.has(issue.priorityId)) &&
            (issue.resolutionId == null || resolutions.has(issue.resolutionId)) && Array.isArray(issue.events));
        seen.add(issue.issueId);
        for (const event of issue.events) {
            only(event, ['historyId', 'itemIndex', 'atMs', 'fromId', 'toId', 'fromLabel', 'toLabel']);
            check((event.fromLabel === undefined || label(event.fromLabel)) && (event.toLabel === undefined || label(event.toLabel)));
        }
        const history = restore(issue, type, c.fetchedAtMs);
        check(history.state === 'complete' && history.initialStatusId === issue.initialStatusId &&
            history.transitions.length === issue.events.length);
    }
    return s;
}

export function readSnapshot(port: AnalyticsSnapshotStore, identity: Identity) {
    try {
        const raw = port.read();
        return raw === undefined ? undefined : validateSnapshot(raw as Snapshot, identity);
    } catch (error) {
        throw error instanceof AnalyticsError ? error : new AnalyticsError('corrupt');
    }
}

export function replaceSnapshot(port: AnalyticsSnapshotStore, identity: Identity, snapshot: Snapshot, state: AccessState,
    credentialTag: string) {
    try {
        validateSnapshot(snapshot, identity);
        check(snapshot.runId === state.attempt.runId && snapshot.credentialTag === credentialTag && snapshot.grant === state.grant, 'stale');
        const denied = new Set(state.denied);
        check(!state.checking && !state.restricted && !snapshot.issues.some(issue => denied.has(issue.issueId)), 'restricted');
    } catch (error) {
        throw error instanceof AnalyticsError ? error : new AnalyticsError('corrupt');
    }
    try {
        port.replace(snapshot);
        return { revision: snapshot.revision, durable: true };
    } catch (error) {
        if (!(error instanceof AnalyticsError && error.code === 'durability-uncertain')) throw error;
        const actual = verified('durability-uncertain', () => readSnapshot(port, identity));
        check(actual?.revision === snapshot.revision && actual.runId === snapshot.runId &&
            actual.grant === state.grant && actual.credentialTag === credentialTag, 'durability-uncertain');
        return { revision: actual.revision, durable: false };
    }
}
