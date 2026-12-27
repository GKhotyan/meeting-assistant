import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Access, Fact, Input, InsightsStore, Link, Packet, Reply, Source } from '../../src/infrastructure/storage/issue-insights/contracts';
import { openInsightsStore, type InsightsHost } from '../../src/server/issue-insights-storage';

const [major, minor] = process.versions.node.split('.').map(Number);
export const sqliteTest = major >= 24 || major === 23 && minor >= 8 || major === 22 && minor >= 16 ? test : test.skip;
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const issueId = '9007199254740993';
export const signal = new AbortController().signal;
export const access: Access = {
    scope: { localProject: 'local', site: 'https://a.invalid', jiraProject: '42', connectionId: hash('account'), scopeRev: '1' },
    ticket: 'ticket', accessRev: '1', bindingRev: '1', snapshotRev: '1', activation: '1', criteriaRev: '1', checkedMs: 42,
};
export const key = { access, mid: 'm', signal };
export const issue = { access, issueId, signal };
export const input: Input = {
    transcriptVer: hash('transcript'), sourcesHash: hash('sources'), coverage: 'complete',
    profile: { extractor: 'fixture-v1', model: 'synthetic', destinationHash: hash('destination'), paramsHash: hash('params'), promptHash: hash('prompt') }
};
export const text = 'PIM-1234 needs access. PIM-2 ready. PIM-1234 again. 😃';
export const source: Source = { text, segments: [{ text, startMs: 100, endMs: 200 }], audioId: 'audio', audioStartMs: 1000 };
export const verified = (id = issueId, method: 'direct' | 'manual' = 'direct'): Link =>
    ({ link: 'verified', issueId: id, verifiedKey: id === issueId ? 'PIM-1234' : 'PIM-2', method, checkedMs: 123 });
export const candidate: Extract<Link, { issueId: null }> = { link: 'candidate', method: 'hint', issueId: null, checkedMs: null, verifiedKey: null };
export const fact: Fact = {
    kind: 'blocker', body: 'Waiting for access', state: 'active', certainty: 'reported',
    category: null, episodeId: null, eventMs: null, eventBasis: null
};
export function packet(change: Partial<Fact> = {}, resolution = verified()): Packet {
    return {
        mentions: [{
            ref: 'r', spelling: 'PIM-1234', role: 'discussion', resolution,
            locator: { channel: 'transcript', segment: 0, firstChar: 0, endChar: 8 }
        }],
        observations: [{
            ...fact, ...change, oid: 'o', ref: 'r', origin: 'synthetic', evidence: [
                { segment: 0, firstChar: 9, endChar: 21, quote: 'needs access', audioId: 'audio', startMs: 100, endMs: 200, audioStartMs: 1000 },
                { segment: null, firstChar: 0, endChar: 8, quote: 'PIM-1234', audioId: null, startMs: null, endMs: null, audioStartMs: null },
            ]
        }]
    };
}
export async function ok<T>(reply: Reply<T>) {
    const r = await reply;
    assert.ok(r.ok, JSON.stringify(r));
    return r.value;
}
export function temp(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'issue-test-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    return root;
}
export class Host implements InsightsHost {
    permissions = [access];
    ids = [issueId, '2'];
    generation = 1;
    current: Input | null | 'unverified' = input;
    snapshot = source;
    space = true;
    authorize(a: Access, phase: string) {
        return this.permissions.some(x => isDeepStrictEqual(x, a)) ?
            { generation: String(this.generation), issueIds: this.ids } : null;
    }
    lookup(_a: Access, _mid: string): Input | null | 'unverified' { return this.current; }
    source(_a: Access, _mid: string) { return this.snapshot; }
    hasSpace() { return this.space; }
}
export async function fixture(t: TestContext, host = new Host()) {
    const stores: InsightsStore[] = [];
    t.after(async () => { for (const s of stores) await s.close(); });
    const root = temp(t);
    const store = await ok(openInsightsStore({ root, host, create: true }));
    stores.push(store);
    async function reopen(path = root, repairIndexes = false) {
        await stores.at(-1)!.close();
        const next = await ok(openInsightsStore({ root: path, host, repairIndexes }));
        stores.push(next);
        return next;
    }
    return { store, host, root, reopen, file: join(root, 'plugins/issue-insights/insights.sqlite') };
}
export function begin(mid = 'm', rev = 0, edit = 0) {
    return { ...key, mid, run: randomUUID(), input, createdMs: 10, expectedRev: rev, expectedEdit: edit, force: true };
}
export async function start(s: InsightsStore, p = begin(), data = packet()) {
    const b = await ok(s.beginAttempt(p));
    assert.equal(b.action, 'started');
    const { mid, access, signal, run, input, expectedEdit } = p;
    return { mid, access, signal, run, input, expectedEdit, expectedRev: b.rev, expectedPreviousRun: null as string | null, packet: data };
}
export async function save(s: InsightsStore, data = packet(), mid = 'm', createdMs = 10, a = access) {
    const cmd = await start(s, { ...begin(mid), createdMs, access: a }, data);
    return ok(s.saveMeetingResult(cmd));
}
