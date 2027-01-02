import { createHash, createHmac, randomBytes } from 'node:crypto';
import { PluginRouteConflict, type JiraCloudConnection, type JiraIssueSource, type PluginContext } from '../../plugin-sdk';
import { meetingProjectKey } from './project';
import { transcriptKeys, transcriptSourceId } from './transcript';
import { jiraClient, savedConnection } from './client';
import type { AdditionalPorts, AdditionalReader, MeetingProof } from './additional';
import { sealCards, readSnapshot, scopeFor, snapshotKey, type Issue, type Snapshot } from './saved-issues';

export type { Issue } from './saved-issues';
interface Result {
    configured: boolean;
    issues: Issue[];
    unavailable: string[];
}
export const ocrSourceId = 'screen-ocr';
export const issuesKey = (meetingId: string, source: string) => source === ocrSourceId
    ? 'meeting-issues-' + createHash('sha256').update(meetingId).digest('hex')
    : snapshotKey(meetingId, source);
export function issueSources(context: PluginContext, meetingId: string) {
    const sources: (JiraIssueSource & { hint?: string })[] = [];
    if (context.jira?.issueSources) sources.push(...context.jira.issueSources(meetingId));
    else {
        const keys = context.jira?.issueKeys(meetingId) ?? [];
        if (keys.length) sources.push({ id: ocrSourceId, title: 'Screen OCR', keys });
    }
    try {
        const text = context.transcripts.get(meetingId)?.text;
        if (text?.trim()) {
            const project = meetingProjectKey(context, meetingId);
            const keys = transcriptKeys(text, project);
            const hint = project ? 'No Jira issue references found in the transcript.' :
                'No full issue keys found. Link the meeting project to Jira to recognize spoken numbers.';
            sources.push({ id: transcriptSourceId, title: 'Transcript', keys, hint });
        }
    } catch {
        // A damaged transcript or project link must not block screen sources.
        context.log('operation-failed');
    }
    return sources;
}
const processKey = randomBytes(32);
const cardSource = (id?: string) => id === transcriptSourceId || id === 'ai-screen-analysis';
function fetchForm(meetingId: string, source: string, connection: JiraCloudConnection | undefined, keys: readonly string[], proof?: MeetingProof) {
    if (!connection || !keys.length) return;
    return createHmac('sha256', processKey).update(JSON.stringify([
        meetingId, source, connection.baseUrl, connection.email, connection.apiToken, keys, proof?.seal(source),
    ])).digest('hex');
}
const storageLimit = 1024 * 1024;

function saveSnapshot(context: PluginContext, key: string, snapshot: Snapshot,
    proof?: MeetingProof, source?: string, ids?: Record<string, string>) {
    // Keep descriptions when possible. The scoped store limits the total UTF-8 size.
    function attest(data: Snapshot): Snapshot {
        if (proof && source && ids && Object.keys(ids).length) {
            const checkedMs = Date.now();
            data.proof = { ids, checkedMs, seal: sealCards(proof, source, data, ids, checkedMs) };
        }
        return data;
    }
    const full = attest(snapshot);
    const compact = Buffer.byteLength(JSON.stringify(full)) > storageLimit
        ? attest({ ...snapshot, issues: snapshot.issues.map(issue => ({
            ...issue, ...(issue.description && { description: '', descriptionTruncated: true as const }),
        })) }) : full;
    context.storage.write(key, compact);
}

// Keep the meeting route's issue DTO independent of summary metadata.
export function publicResult<T extends { issues: Issue[] }>(result: T) {
    return { ...result, issues: result.issues.map(({ descriptionTruncated, ...issue }) => issue) };
}

function readSources(context: PluginContext, meetingId: string, proof?: MeetingProof) {
    const connection = savedConnection(context);
    const sources = issueSources(context, meetingId).map(({ id, title, keys, hint }) => {
        const formVersion = fetchForm(meetingId, id, connection, keys, cardSource(id) ? proof : undefined);
        try {
            if (!keys.length) return { id, title, hint, detected: 0 };
            const snapshot = connection && readSnapshot(context.storage, issuesKey(meetingId, id), connection, keys);
            return { id, title, detected: keys.length, keys, formVersion, result: snapshot && { issues: snapshot.issues, unavailable: snapshot.unavailable } };
        } catch {
            return { id, title, detected: keys.length, keys, formVersion, error: 'Could not read the saved Jira issues for this source.' };
        }
    });
    return { configured: Boolean(connection), destination: connection?.baseUrl, sources };
}

export function createMeetingIssues(transport: typeof fetch, onActivity?: (id: string, busy: boolean) => void,
    meetingProof?: AdditionalReader['meetingProof'], checkCards?: AdditionalPorts['checkCards']) {
    const running = new Set<string>();

    type Options = { source?: string; formVersion?: unknown; automated?: boolean };
    function prepare(context: PluginContext, meetingId: string, { source, formVersion, automated = false }: Options,
        connection = savedConnection(context)) {
        const readKeys = () => source === undefined ? context.jira?.issueKeys(meetingId) ?? [] :
            issueSources(context, meetingId).find(item => item.id === source)?.keys ?? [];
        const keys = readKeys();
        if (source !== undefined && !keys.length)
            throw new PluginRouteConflict('This source has no saved Jira issue keys for this meeting.');
        const proof = cardSource(source) ? meetingProof?.(meetingId) : undefined;
        const version = fetchForm(meetingId, source ?? ocrSourceId, connection, keys, proof);
        if (!automated && (formVersion !== version || source !== undefined && !version))
            throw new PluginRouteConflict('Refresh the Jira tab and review the issue source and destination again.');
        return { source, automated, readKeys, keys, proof, connection };
    }

    function cardLoader(connection: JiraCloudConnection, signal: AbortSignal) {
        const client = jiraClient(transport, connection, signal);
        async function read(key: string, projectId?: string) {
            let id: string | undefined;
            let denied = false;
            const issue = await client.issue(key, projectId ? {
                projectId, accept(value) { id = value; },
            } : undefined, () => { denied = true; });
            return { issue, id, denied };
        }
        const requests = new Map<string, ReturnType<typeof read>>();
        return { client, load(key: string, projectId?: string) {
            // Share a read only when both sources apply the same project checks.
            const cacheKey = JSON.stringify([key, projectId]);
            const existing = requests.get(cacheKey);
            if (existing) return existing;
            const request = read(key, projectId);
            requests.set(cacheKey, request);
            return request;
        } };
    }

    async function execute(context: PluginContext, meetingId: string, signal: AbortSignal,
        plan: ReturnType<typeof prepare>, { client, load }: ReturnType<typeof cardLoader>, preserveCards = false): Promise<Result> {
        const { source, automated, readKeys, keys, proof, connection } = plan;
        if (!connection || !keys.length) return { configured: Boolean(connection), issues: [], unavailable: [] };
        const key = issuesKey(meetingId, source ?? ocrSourceId);
        const previous = readSnapshot(context.storage, key, connection, keys);
        // Recheck each plan after prior sources have completed and before starting transport.
        const currentConnection = savedConnection(context);
        const scope = scopeFor(connection, keys);
        if (!currentConnection || currentConnection.apiToken !== connection.apiToken ||
            scopeFor(currentConnection, readKeys()) !== scope ||
            (cardSource(source) && proof?.seal(source) !== meetingProof?.(meetingId)?.seal(source)))
            throw new PluginRouteConflict('The Jira connection or recognized issues changed. Fetch the issues again.');
        signal.throwIfAborted();
        const ids: Record<string, string> = {};
        const denied = new Set<string>();
        const old = previous?.proof;
        const prior = proof && source && old && old.seal === sealCards(proof, source, previous!, old.ids, old.checkedMs)
            ? old.ids : {};
        const linked = proof && keys.filter(key => key.startsWith(proof.scope.projectKey + '-'));
        const finish = proof && linked?.length ? checkCards?.(proof.scope, linked, prior) : undefined;
        const results: (Issue | undefined)[] = [];
        let next = 0;
        async function loadIssues() {
            while (next < keys.length && !client.expired) {
                context.stopping?.throwIfAborted();
                const index = next++;
                const issueKey = keys[index];
                const scope = proof?.scope;
                const project = scope && issueKey.startsWith(scope.projectKey + '-') ? scope.projectId : undefined;
                const card = await load(issueKey, project);
                if (card.denied) denied.add(issueKey);
                if (card.id) ids[issueKey] = card.id;
                results[index] = card.issue;
            }
        }
        let checked = false;
        try {
            await Promise.all(Array.from({ length: Math.min(6, keys.length) }, loadIssues));
            if (cardSource(source) && proof?.seal(source) !== meetingProof?.(meetingId)?.seal(source))
                throw new PluginRouteConflict('The Jira project changed. Fetch the issues again.');
            checked = true;
        } finally {
            finish?.(checked ? ids : {}, denied);
        }
        signal.throwIfAborted();
        const current = savedConnection(context);
        const currentKeys = readKeys();
        if (!current || current.apiToken !== connection.apiToken || scopeFor(current, currentKeys) !== scope)
            throw new PluginRouteConflict('The Jira connection or recognized issues changed. Fetch the issues again.');
        const issues = results.filter(issue => issue !== undefined);
        const unavailable = keys.filter((_, index) => !results[index]);
        // Keep the last signed selection on a partial technical failure.
        const incomplete = unavailable.some(key => !denied.has(key) &&
            (prior[key] || preserveCards && previous?.issues.some(issue => issue.key === key)));
        const revoked = preserveCards && previous?.issues.some(issue => denied.has(issue.key));
        if (revoked || !incomplete && (!unavailable.length || !previous || (!automated && issues.length))) {
            try { saveSnapshot(context, key, { scope, issues, unavailable }, proof, source, ids); }
            catch (error) {
                if (!automated) throw error;
                // A cache write failure must not stop summary generation.
                context.log('operation-failed');
            }
        }
        return { configured: true, issues, unavailable };
    }

    async function exclusive<T>(meetingId: string, run: () => Promise<T>): Promise<T> {
        if (running.has(meetingId)) throw new PluginRouteConflict('Jira issues are already being fetched.');
        running.add(meetingId);
        onActivity?.(meetingId, true);
        try { return await run(); }
        finally {
            running.delete(meetingId);
            onActivity?.(meetingId, false);
        }
    }

    return {
        savedSources(context: PluginContext, meetingId: string) {
            return readSources(context, meetingId).sources;
        },
        sources(context: PluginContext, meetingId: string) {
            const { configured, sources, destination } = readSources(context, meetingId, meetingProof?.(meetingId));
            return { configured, destination, running: running.has(meetingId), sources: sources.map(source => ({
                ...source, result: source.result && publicResult(source.result),
            })) };
        },
        cached(context: PluginContext, meetingId: string, fetchedOcrIssues?: Issue[]): Issue[] {
            return readSources(context, meetingId).sources.flatMap(source =>
                (source.id === ocrSourceId ? fetchedOcrIssues ?? source.result?.issues : source.result?.issues) ?? []);
        },
        status(context: PluginContext, meetingId: string) {
            const connection = savedConnection(context);
            const keys = context.jira?.issueKeys(meetingId) ?? [];
            const snapshot = connection && readSnapshot(context.storage, issuesKey(meetingId, ocrSourceId), connection, keys);
            return {
                configured: Boolean(connection), destination: connection?.baseUrl,
                formVersion: fetchForm(meetingId, ocrSourceId, connection, keys),
                running: running.has(meetingId),
                result: snapshot && publicResult({ issues: snapshot.issues, unavailable: snapshot.unavailable }),
            };
        },
        async fetch(context: PluginContext, meetingId: string, signal: AbortSignal, options: Options = {}): Promise<Result> {
            return exclusive(meetingId, async () => {
                const plan = prepare(context, meetingId, options);
                if (!plan.connection || !plan.keys.length)
                    return { configured: Boolean(plan.connection), issues: [], unavailable: [] };
                return execute(context, meetingId, signal, plan, cardLoader(plan.connection, signal));
            });
        },
        async fetchSources(context: PluginContext, meetingId: string, signal: AbortSignal, selections: Options[]) {
            return exclusive(meetingId, async () => {
                const connection = savedConnection(context);
                if (!connection) throw new PluginRouteConflict('Save a Jira connection first.');
                const plans = selections.map(options => prepare(context, meetingId, options, connection));
                const loader = cardLoader(connection, signal);
                const outcomes = [];
                for (const plan of plans) {
                    try {
                        const result = await execute(context, meetingId, signal, plan, loader, true);
                        outcomes.push({ source: plan.source, unavailable: result.unavailable });
                    } catch (error) {
                        outcomes.push({ source: plan.source, error: error instanceof PluginRouteConflict ? error.message :
                            'Could not load or save Jira issues for this source.' });
                    }
                }
                return { outcomes };
            });
        },
    };
}
