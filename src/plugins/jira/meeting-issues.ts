import { createHash, createHmac, randomBytes } from 'node:crypto';
import { PluginRouteConflict, type JiraCloudConnection, type JiraIssueSource, type PluginContext } from '../../plugin-sdk';
import { meetingProjectKey } from './project';
import { transcriptKeys, transcriptSourceId } from './transcript';
import { jiraClient, savedConnection } from './client';

export type Issue = NonNullable<Awaited<ReturnType<ReturnType<typeof jiraClient>['issue']>>>;
interface Result {
    configured: boolean;
    issues: Issue[];
    unavailable: string[];
}
interface Snapshot {
    scope: string;
    issues: Issue[];
    unavailable: string[];
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const ocrSourceId = 'screen-ocr';
export const issuesKey = (meetingId: string, source: string) => 'meeting-issues-' +
    digest(source === ocrSourceId ? meetingId : JSON.stringify([meetingId, source]));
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
            sources.push({ id: transcriptSourceId, title: 'Fetch Jira issues from transcript', keys, hint });
        }
    } catch {
        // A damaged transcript or project link must not block screen sources.
        context.log('operation-failed');
    }
    return sources;
}
const processKey = randomBytes(32);
function fetchForm(meetingId: string, source: string, connection: JiraCloudConnection | undefined, keys: readonly string[]) {
    if (!connection || !keys.length) return;
    return createHmac('sha256', processKey).update(JSON.stringify([
        meetingId, source, connection.baseUrl, connection.email, connection.apiToken, keys,
    ])).digest('hex');
}
const scopeFor = (connection: JiraCloudConnection, keys: readonly string[]) =>
    digest(JSON.stringify([connection.baseUrl, connection.email, keys]));
const issuePath = /^\/browse\/[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const storageLimit = 1024 * 1024;

function readSnapshot(context: PluginContext, key: string, connection: JiraCloudConnection, keys: readonly string[]) {
    const snapshot = context.storage.read(key) as Snapshot | undefined;
    if (snapshot === undefined) return;
    if (typeof snapshot?.scope !== 'string' || !Array.isArray(snapshot.issues) || !Array.isArray(snapshot.unavailable))
        throw Error('Invalid saved Jira issues');
    if (snapshot.scope !== scopeFor(connection, keys)) return;
    const allowed = new Set(keys);
    if (!snapshot.issues.every(issue => issue && allowed.has(issue.key) &&
        typeof issue.url === 'string' && issue.url.startsWith(connection.baseUrl) &&
        issuePath.test(issue.url.slice(connection.baseUrl.length)) &&
        typeof issue.summary === 'string' && (issue.status === null || typeof issue.status === 'string') &&
        typeof issue.description === 'string' &&
        (issue.descriptionTruncated === undefined || issue.descriptionTruncated === true)) ||
        !snapshot.unavailable.every(key => allowed.has(key)))
        throw Error('Invalid saved Jira issues');
    return snapshot;
}

function saveSnapshot(context: PluginContext, key: string, snapshot: Snapshot) {
    // Keep descriptions when possible. The scoped store limits the total UTF-8 size.
    const compact = Buffer.byteLength(JSON.stringify(snapshot)) > storageLimit
        ? { ...snapshot, issues: snapshot.issues.map(issue => ({
            ...issue, ...(issue.description && { description: '', descriptionTruncated: true }),
        })) } : snapshot;
    context.storage.write(key, compact);
}

// Keep the meeting route's issue DTO independent of summary metadata.
export function publicResult<T extends { issues: Issue[] }>(result: T) {
    return { ...result, issues: result.issues.map(({ descriptionTruncated, ...issue }) => issue) };
}

function readSources(context: PluginContext, meetingId: string) {
    const connection = savedConnection(context);
    const sources = issueSources(context, meetingId).map(({ id, title, keys, hint }) => {
        const formVersion = fetchForm(meetingId, id, connection, keys);
        try {
            if (!keys.length) return { id, title, hint };
            const snapshot = connection && readSnapshot(context, issuesKey(meetingId, id), connection, keys);
            return { id, title, formVersion, result: snapshot && { issues: snapshot.issues, unavailable: snapshot.unavailable } };
        } catch {
            return { id, title, formVersion, error: 'Could not read the saved Jira issues for this source.' };
        }
    });
    return { configured: Boolean(connection), destination: connection?.baseUrl, sources };
}

export function createMeetingIssues(transport: typeof fetch, onActivity?: (id: string, busy: boolean) => void) {
    const running = new Set<string>();

    return {
        savedSources(context: PluginContext, meetingId: string) {
            return readSources(context, meetingId).sources;
        },
        sources(context: PluginContext, meetingId: string) {
            const { configured, sources, destination } = readSources(context, meetingId);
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
            const snapshot = connection && readSnapshot(context, issuesKey(meetingId, ocrSourceId), connection, keys);
            return {
                configured: Boolean(connection), destination: connection?.baseUrl,
                formVersion: fetchForm(meetingId, ocrSourceId, connection, keys),
                running: running.has(meetingId),
                result: snapshot && publicResult({ issues: snapshot.issues, unavailable: snapshot.unavailable }),
            };
        },
        async fetch(context: PluginContext, meetingId: string, signal: AbortSignal,
            { source, formVersion, automated = false }: { source?: string; formVersion?: unknown; automated?: boolean } = {}): Promise<Result> {
            if (running.has(meetingId)) throw new PluginRouteConflict('Jira issues are already being fetched.');
            const readKeys = () => source === undefined ? context.jira?.issueKeys(meetingId) ?? [] :
                issueSources(context, meetingId).find(item => item.id === source)?.keys ?? [];
            const keys = readKeys();
            if (source !== undefined && !keys.length)
                throw new PluginRouteConflict('This source has no saved Jira issue keys for this meeting.');
            const connection = savedConnection(context);
            if (!automated && formVersion !== fetchForm(meetingId, source ?? ocrSourceId, connection, keys))
                throw new PluginRouteConflict('Refresh the Jira tab and review the issue source and destination again.');
            if (!connection || !keys.length)
                return { configured: Boolean(connection), issues: [], unavailable: [] };

            const key = issuesKey(meetingId, source ?? ocrSourceId);
            const previous = readSnapshot(context, key, connection, keys);
            running.add(meetingId);
            onActivity?.(meetingId, true);
            try {
                const client = jiraClient(transport, connection, signal);
                const results: (Issue | undefined)[] = [];
                let next = 0;
                async function loadIssues() {
                    while (next < keys.length && !client.expired) {
                        context.stopping?.throwIfAborted();
                        const index = next++;
                        results[index] = await client.issue(keys[index]);
                    }
                }
                await Promise.all(Array.from({ length: Math.min(6, keys.length) }, loadIssues));
                signal.throwIfAborted();
                const current = savedConnection(context);
                const currentKeys = readKeys();
                const scope = scopeFor(connection, keys);
                if (!current || current.apiToken !== connection.apiToken || scopeFor(current, currentKeys) !== scope)
                    throw new PluginRouteConflict('The Jira connection or recognized issues changed. Fetch the issues again.');
                const issues = results.filter(issue => issue !== undefined);
                const unavailable = keys.filter((_, index) => !results[index]);
                if (!unavailable.length || !previous || (!automated && issues.length)) {
                    try { saveSnapshot(context, key, { scope, issues, unavailable }); }
                    catch (error) {
                        if (!automated) throw error;
                        // A cache write failure must not stop summary generation.
                        context.log('operation-failed');
                    }
                }
                return { configured: true, issues, unavailable };
            } finally {
                running.delete(meetingId);
                onActivity?.(meetingId, false);
            }
        },
    };
}
