import { createHash } from 'node:crypto';
import { PluginRouteConflict, type JiraCloudConnection, type PluginContext } from '../../plugin-sdk';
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
    if (context.jira?.issueSources) return context.jira.issueSources(meetingId);
    const keys = context.jira?.issueKeys(meetingId) ?? [];
    return keys.length ? [{ id: ocrSourceId, title: 'Screen OCR', keys }] : [];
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
    const sources = issueSources(context, meetingId).map(({ id, title, keys }) => {
        try {
            const snapshot = connection && readSnapshot(context, issuesKey(meetingId, id), connection, keys);
            return { id, title, result: snapshot && { issues: snapshot.issues, unavailable: snapshot.unavailable } };
        } catch {
            return { id, title, error: 'Could not read the saved Jira issues for this source.' };
        }
    });
    return { configured: Boolean(connection), sources };
}

export function createMeetingIssues(transport: typeof fetch, onActivity?: (id: string, busy: boolean) => void) {
    const running = new Set<string>();

    return {
        savedSources(context: PluginContext, meetingId: string) {
            return readSources(context, meetingId).sources;
        },
        sources(context: PluginContext, meetingId: string) {
            const { configured, sources } = readSources(context, meetingId);
            return { configured, running: running.has(meetingId), sources: sources.map(source => ({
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
                configured: Boolean(connection),
                running: running.has(meetingId),
                result: snapshot && publicResult({ issues: snapshot.issues, unavailable: snapshot.unavailable }),
            };
        },
        async fetch(context: PluginContext, meetingId: string, signal: AbortSignal,
            { source, automated = false }: { source?: string; automated?: boolean } = {}): Promise<Result> {
            if (running.has(meetingId)) throw new PluginRouteConflict('Jira issues are already being fetched.');
            const readKeys = () => source === undefined ? context.jira?.issueKeys(meetingId) ?? [] :
                issueSources(context, meetingId).find(item => item.id === source)?.keys ?? [];
            const keys = readKeys();
            if (source !== undefined && !keys.length)
                throw new PluginRouteConflict('This source has no saved Jira issue keys for this meeting.');
            const connection = savedConnection(context);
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
