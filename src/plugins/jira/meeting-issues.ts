import { createHash } from 'node:crypto';
import { PluginRouteConflict, type JiraCloudConnection, type PluginContext } from '../../plugin-sdk';
import { jiraClient, savedConnection } from './client';

type Issue = NonNullable<Awaited<ReturnType<ReturnType<typeof jiraClient>['issue']>>>;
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
const storageKey = (meetingId: string) => 'meeting-issues-' + digest(meetingId);
const scopeFor = (connection: JiraCloudConnection, keys: readonly string[]) =>
    digest(JSON.stringify([connection.baseUrl, connection.email, keys]));
const issuePath = /^\/browse\/[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const storageLimit = 1024 * 1024;

function readSnapshot(context: PluginContext, meetingId: string, connection: JiraCloudConnection, keys: readonly string[]) {
    const snapshot = context.storage.read(storageKey(meetingId)) as Snapshot | undefined;
    if (snapshot === undefined) return;
    if (typeof snapshot?.scope !== 'string' || !Array.isArray(snapshot.issues) || !Array.isArray(snapshot.unavailable))
        throw Error('Invalid saved Jira issues');
    if (snapshot.scope !== scopeFor(connection, keys)) return;
    const allowed = new Set(keys);
    if (!snapshot.issues.every(issue => issue && allowed.has(issue.key) &&
        typeof issue.url === 'string' && issue.url.startsWith(connection.baseUrl) &&
        issuePath.test(issue.url.slice(connection.baseUrl.length)) &&
        typeof issue.summary === 'string' && (issue.status === null || typeof issue.status === 'string') &&
        typeof issue.description === 'string') ||
        !snapshot.unavailable.every(key => allowed.has(key)))
        throw Error('Invalid saved Jira issues');
    return snapshot;
}

function saveSnapshot(context: PluginContext, meetingId: string, snapshot: Snapshot) {
    // Keep descriptions when possible. The scoped store limits the total UTF-8 size.
    const compact = Buffer.byteLength(JSON.stringify(snapshot)) > storageLimit
        ? { ...snapshot, issues: snapshot.issues.map(issue => ({ ...issue, description: '' })) } : snapshot;
    context.storage.write(storageKey(meetingId), compact);
}

export function createMeetingIssues(transport: typeof fetch) {
    const running = new Set<string>();

    return {
        status(context: PluginContext, meetingId: string) {
            const connection = savedConnection(context);
            const keys = context.jira?.issueKeys(meetingId) ?? [];
            const snapshot = connection && readSnapshot(context, meetingId, connection, keys);
            return {
                configured: Boolean(connection),
                running: running.has(meetingId),
                result: snapshot && { issues: snapshot.issues, unavailable: snapshot.unavailable },
            };
        },
        async fetch(context: PluginContext, meetingId: string, signal: AbortSignal, includeDescription: boolean): Promise<Result> {
            if (running.has(meetingId)) throw new PluginRouteConflict('Jira issues are already being fetched.');
            const keys = context.jira?.issueKeys(meetingId) ?? [];
            const connection = savedConnection(context);
            if (!connection || !keys.length)
                return { configured: Boolean(connection), issues: [], unavailable: [] };

            const previous = readSnapshot(context, meetingId, connection, keys);
            running.add(meetingId);
            try {
                const client = jiraClient(transport, connection, signal);
                const results: (Issue | undefined)[] = [];
                let next = 0;
                async function loadIssues() {
                    while (next < keys.length && !client.expired) {
                        const index = next++;
                        results[index] = await client.issue(keys[index], includeDescription);
                    }
                }
                await Promise.all(Array.from({ length: Math.min(6, keys.length) }, loadIssues));
                signal.throwIfAborted();
                const current = savedConnection(context);
                const currentKeys = context.jira?.issueKeys(meetingId) ?? [];
                const scope = scopeFor(connection, keys);
                if (!current || current.apiToken !== connection.apiToken || scopeFor(current, currentKeys) !== scope)
                    throw new PluginRouteConflict('The Jira connection or recognized issues changed. Fetch the issues again.');
                const issues = results.filter(issue => issue !== undefined);
                const unavailable = keys.filter((_, index) => !results[index]);
                if (!unavailable.length || !previous || (includeDescription && issues.length)) {
                    try { saveSnapshot(context, meetingId, { scope, issues, unavailable }); }
                    catch (error) {
                        if (includeDescription) throw error;
                        // A cache write failure must not stop summary generation.
                        context.log('operation-failed');
                    }
                }
                return { configured: true, issues, unavailable };
            } finally { running.delete(meetingId); }
        },
    };
}
