import { createHash } from 'node:crypto';
import type { JiraCloudConnection } from '../../plugin-sdk';
import type { jiraClient } from './client';
import { transcriptSourceId } from './transcript';

export type Issue = NonNullable<Awaited<ReturnType<ReturnType<typeof jiraClient>['issue']>>>;
type CardSeal = { seal(value: unknown): string };
export interface Snapshot {
    proof?: { ids: Record<string, string>; checkedMs: number; seal: string };
    scope: string;
    issues: Issue[];
    unavailable: string[];
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const snapshotKey = (meetingId: string, source: string) =>
    'meeting-issues-' + digest(JSON.stringify([meetingId, source]));
type Account = Pick<JiraCloudConnection, 'baseUrl' | 'email'>;
export const scopeFor = (connection: Account, keys: readonly string[]) =>
    digest(JSON.stringify([connection.baseUrl, connection.email, keys]));
const issuePath = /^\/browse\/[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;

export function readSnapshot(storage: { read(key: string): unknown }, key: string,
    connection: Account, keys: readonly string[]) {
    const snapshot = storage.read(key) as Snapshot | undefined;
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

export function sealCards(proof: CardSeal, source: string, snapshot: Snapshot,
    ids: Record<string, string>, checkedMs: number) {
    return proof.seal([source, snapshot.scope, snapshot.issues, snapshot.unavailable, ids, checkedMs]);
}

// Host-only read. The storage key binds the meeting and source, while the
// stored scope binds the account, site and exact ordered selection.
export function readJiraMeetingIssuesV1(read: (key: string) => unknown, account: Account, meetingId: string,
    source: 'transcript' | 'ai-screen-analysis', keys: readonly string[], proof?: CardSeal) {
    if ((source !== transcriptSourceId && source !== 'ai-screen-analysis') || !keys.length) return [];
    const snapshot = readSnapshot({ read }, snapshotKey(meetingId, source), account, keys);
    const saved = snapshot?.proof;
    const valid = snapshot && proof && saved && saved.seal === sealCards(proof, source, snapshot, saved.ids, saved.checkedMs);
    return (snapshot?.issues ?? []).filter(issue => issue.url === account.baseUrl + '/browse/' + issue.key)
        .map(({ key, summary, status, description, descriptionTruncated }) =>
            ({ source, key, summary, status, description,
                ...(valid && saved.ids[key] ? { identity: { id: saved.ids[key], checkedMs: saved.checkedMs } } : {}),
                ...(descriptionTruncated && { descriptionTruncated }) }));
}
