import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { PublishedWriteError } from '../../src/core/write-json';
import { AnalyticsHost } from '../../src/server/jira-analytics-storage';
import { analyticsSnapshotBytes, ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { AnalyticsError } from '../../src/plugin-sdk';
import { buildCatalog } from '../../src/plugins/jira-analytics/catalog';
import { formatDuration } from '../../src/plugins/jira-analytics/cycle-time';
import { replaceSnapshot, selection, type Preferences, type Snapshot, type StoredIssue } from '../../src/plugins/jira-analytics/storage';
import { buildSample } from '../../src/plugins/jira-analytics/frontend/sample.js';

const identity = { maProjectId: 'local', jiraProjectId: '27', connectionId: 'a'.repeat(64), site: 'https://fixture.atlassian.net' };
const credential = 'c'.repeat(64);
const prefs: Preferences = { initialized: true, cycleIds: ['1'], completionIds: ['2', '3'],
    priorityColors: { '7': '#216443' }, panelOpen: true, groups: { types: false }, visiblePercentiles: [],
    excludedResolutionIds: [], priorities: { mode: 'defaults' }, types: { mode: 'explicit', ids: ['4'] },
    period: { preset: 'custom', startDate: '2026-03-01', endDate: '2026-03-30' } };
const range = { startMs: 0, endMs: 100 };
const binding = { source: 'analytics', key: 'EX', name: 'Example' } as const;
type Scope = ReturnType<AnalyticsHost['open']>;
function fixture(t: TestContext) {
    const root = fs.mkdtempSync(join(tmpdir(), 'analytics-'));
    const dir = join(root, 'plugins/jira-analytics');
    const hosts: AnalyticsHost[] = [];
    function start(reserve?: number) {
        const host = new AnalyticsHost(root, reserve);
        hosts.push(host);
        return host;
    }
    const host = start();
    const scope = host.open(identity, credential, () => {});
    const { storage } = scope;
    storage.saveBinding(binding);
    t.after(async () => {
        for (const host of hosts) await host.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });
    function file(prefix = 'snapshot') {
        return join(dir, fs.readdirSync(dir).find(name => name.startsWith(prefix + '-') && name.endsWith('.json'))!);
    }
    return { root, dir, file, start, host, scope, storage };
}

function issue(id = 1): StoredIssue {
    const chain = ['1', '2', '3', '1', '2', '3'];
    return { issueId: String(id), key: 'EX-' + id, projectId: '27', summary: 'Example', typeId: '4', priorityId: '7',
        resolutionId: null, currentStatusId: '3', createdMs: 0, updatedMs: 50, initialStatusId: '1',
        events: chain.slice(1).map((toId, i) => ({ historyId: String(i + 1), itemIndex: 0,
            atMs: (i + 1) * 10, fromId: chain[i], toId })) };
}
function prepare(scope: Scope, issues: StoredIssue[] = [issue()], runId = crypto.randomUUID()): Snapshot {
    const { storage } = scope;
    storage.begin(runId);
    const { grant } = storage.finishCheck(runId, { projectVerified: true, restoredIds: [] });
    const catalog = buildCatalog({ workflowStatuses: [{ id: '4', name: 'Story', hierarchyLevel: 0,
        statuses: ['1', '2', '3'].map(id => ({ id, name: 'Status ' + id })) }],
        priorities: [{ id: '7', name: 'Normal' }], priorityColors: prefs.priorityColors, verifiedStatusOrder: ['1', '2', '3'] });
    return { schemaVersion: 1, identity: storage.identity, revision: crypto.randomUUID(), runId, sourceRevision: 's1',
        grant, credentialTag: credential, savedAtMs: 120, coverage: { ...range, statusIds: ['2', '3'], complete: true,
            checkedAtMs: 100, fetchedAtMs: 110, queryVersion: 'v1', candidates: issues.length, excluded: {} },
        catalog: { ...catalog, statusIdsByType: Object.fromEntries(catalog.statusIdsByType) }, issues };
}
async function publish(scope: Scope, issues?: StoredIssue[]) {
    const snapshot = prepare(scope, issues);
    assert.deepEqual(await scope.replace(snapshot), { revision: snapshot.revision, durable: true });
    scope.storage.finish(snapshot.runId);
    return snapshot;
}
async function current(scope: Scope) {
    const result = await scope.query({ kind: 'state' });
    assert.equal(result.status, 'available');
    return result;
}
async function points(scope: Scope) {
    const { version } = await current(scope);
    const result = await scope.query({ kind: 'points', version, range });
    assert.equal(result.status, 'points');
    return result;
}

test('first use, one durable snapshot, independent settings and restart without Jira', async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
    const { scope, start, storage, dir, file, host } = fixture(t);
    assert.equal(storage.preferences(), undefined);
    assert.equal((await scope.query({ kind: 'state' })).status, 'missing');
    const saved = storage.savePreferences(prefs);
    const first = await publish(scope);
    const old = await current(scope);
    assert.ok(!JSON.stringify(old).includes(credential));
    assert.deepEqual(selection(storage.activeBinding()), { source: 'analytics', key: 'EX', id: '27', revision: storage.binding()!.revision });
    const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
    assert.deepEqual(data, first);
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const next = await publish(scope, []);
    assert.equal(fs.readdirSync(dir).length, 4);
    assert.equal((await points(scope)).items.length, 0);
    await assert.rejects(scope.query({ kind: 'points', range, version: old.version }), { code: 'stale' });
    await host.shutdown();
    const restart = start().open(identity, credential, () => {});
    assert.equal((await current(restart)).version.snapshotRevision, next.revision);
    assert.deepEqual(restart.storage.preferences(), saved);
    assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('snapshot-')).length, 1);
});

test('coverage, reopen, narrower dates, completion subset, settings and revision-bound detail', async t => {
    const { scope, storage } = fixture(t);
    const saved = storage.savePreferences(prefs);
    await publish(scope);
    const result = await points(scope);
    const { version } = result;
    assert.equal(result.items[0].cycleMs, 20);
    assert.equal(result.items[0].completionMs, 40);
    const detail = await scope.query({ kind: 'issue', version, range, issueId: '1' });
    assert.equal(detail.status, 'issue');
    assert.equal(detail.issue.reopenCount, 1);
    assert.equal(detail.issue.intervals.items.length, 6);
    assert.equal(detail.issue.transitions.items.length, 5);
    const catalog = await scope.query({ kind: 'catalog', version, group: 'statuses' });
    assert.equal(catalog.status, 'catalog');
    assert.equal(catalog.items.length, 3);
    const narrow = await scope.query({ kind: 'points', version: (await current(scope)).version, range: { startMs: 40, endMs: 41 } });
    assert.equal(narrow.status, 'points');
    assert.deepEqual(narrow.items, result.items);
    await assert.rejects(scope.query({ kind: 'points', version: narrow.version, range, cursor: 1 }), { code: 'stale' });
    for (const larger of [{ startMs: -1, endMs: 50 }, { startMs: 40, endMs: 101 }]) {
        const reply = await scope.query({ kind: 'points', version: (await current(scope)).version, range: larger });
        assert.equal(reply.status, 'points');
        assert.equal(reply.coverage.state, 'as-of');
        assert.deepEqual(reply.items, result.items);
    }
    function edit(changes: Partial<Preferences>) {
        storage.savePreferences({ ...prefs, ...changes }, storage.preferences()!.revision);
    }
    edit({ completionIds: ['3'], cycleIds: ['1', '2'] });
    assert.throws(() => storage.savePreferences(prefs, saved.revision), { code: 'stale' });
    await assert.rejects(scope.query({ kind: 'issue', version, range, issueId: '1' }), { code: 'stale' });
    assert.equal((await points(scope)).items[0].cycleMs, 40);
    assert.equal((await points(scope)).items[0].completionMs, 50);
    edit({ completionIds: ['1', '3'] });
    const gap = await scope.query({ kind: 'coverage', range, version: (await current(scope)).version });
    assert.equal(gap.status, 'coverage');
    assert.equal(gap.coverage.state, 'additional-data-required');
    edit({ completionIds: [], cycleIds: [], types: { mode: 'explicit', ids: [] } });
    assert.deepEqual(storage.preferences()?.completionIds, []);
    assert.deepEqual(storage.preferences()?.cycleIds, []);
});

test('Nave durations survive disk and a local change of working statuses', async t => {
    const { storage, scope } = fixture(t);
    const minutes = [30384, 2165, 23234, 9827, 27, 1538, 4102];
    let elapsed = 0;
    const ids = minutes.map((_, i) => String(i + 101));
    const events = minutes.map((duration, i) => ({ historyId: ids[i], itemIndex: 0, fromId: ids[i],
        toId: ids[i + 1] ?? '3', atMs: elapsed += duration * 60000 }));
    const saved = storage.savePreferences({ ...prefs, cycleIds: ids });
    const snapshot = prepare(scope, [{ ...issue(), events, initialStatusId: '101', updatedMs: elapsed }]);
    const endMs = elapsed + 1;
    Object.assign(snapshot.coverage, { endMs, checkedAtMs: endMs, fetchedAtMs: endMs });
    snapshot.savedAtMs = endMs;
    await scope.replace(snapshot);
    storage.finish(snapshot.runId);
    async function label() {
        const result = await scope.query({ kind: 'points', range: { startMs: 0, endMs }, version: (await current(scope)).version });
        assert.equal(result.status, 'points');
        return formatDuration(result.items[0].cycleMs);
    }
    assert.equal(await label(), '49d 11h 57m');
    storage.savePreferences({ ...prefs, cycleIds: ['105'] }, saved.revision);
    assert.equal(await label(), '27m');
});

test('corrupt data, unsafe targets, identity and schema errors preserve preferences and binding', async t => {
    const { storage, scope, file, dir } = fixture(t);
    const saved = storage.savePreferences(prefs);
    const b = storage.binding();
    const snapshot = await publish(scope);
    const path = file();
    for (const [data, code] of [
        ['{', 'corrupt'], [Buffer.from([0xff]), 'corrupt'], [JSON.stringify({ ...snapshot, schemaVersion: 2 }), 'unsupported-schema'],
        [JSON.stringify({ ...snapshot, identity: { ...identity, maProjectId: 'other' } }), 'namespace-mismatch'],
        [JSON.stringify({ ...snapshot, identity: { ...identity, site: 'https://other.atlassian.net' } }), 'namespace-mismatch'],
        [JSON.stringify({ ...snapshot, issues: [{ ...issue(), events: [] }] }), 'corrupt'],
    ] as const) {
        fs.writeFileSync(path, data);
        await assert.rejects(scope.query({ kind: 'state' }), { code });
    }
    fs.writeFileSync(path, JSON.stringify(snapshot));
    await current(scope);
    const link = join(dir, 'other');
    fs.linkSync(path, link);
    await assert.rejects(scope.query({ kind: 'state' }), { code: 'corrupt' });
    await assert.rejects(scope.replace(prepare(scope)), { code: 'write-failed' });
    fs.unlinkSync(path);
    fs.symlinkSync(link, path);
    await assert.rejects(scope.query({ kind: 'state' }), { code: 'corrupt' });
    fs.unlinkSync(path);
    assert.deepEqual(storage.preferences(), saved);
    assert.deepEqual(storage.binding(), b);
    await publish(scope);
    fs.writeFileSync(file('prefs'), '{');
    assert.throws(() => storage.savePreferences(prefs), { code: 'invalid-preferences' });
    fs.writeFileSync(file('binding'), '{');
    assert.throws(() => storage.saveBinding(binding), { code: 'invalid-binding' });
});

test('reject incomplete coverage, extraneous fields, invalid history and duplicate IDs before publication', async t => {
    const { scope } = fixture(t);
    const first = await publish(scope);
    const next = prepare(scope);
    for (const bad of [
        { ...next, coverage: { ...next.coverage, complete: false } },
        { ...next, coverage: { ...next.coverage, candidates: 2 } },
        { ...next, issues: [{ ...issue(), description: 'extra' }] },
        { ...next, issues: [{ ...issue(), initialStatusId: '3' }] },
        { ...next, issues: [{ ...issue(), events: [{ ...issue().events[0], author: 'extra' }] }] },
        { ...next, issues: [issue(), issue()], coverage: { ...next.coverage, candidates: 2 } },
    ]) await assert.rejects(scope.replace(bad), { code: 'corrupt' });
    await assert.rejects(scope.replace({ ...next, issues: [{ ...issue(), projectId: '28' }] }), { code: 'namespace-mismatch' });
    await assert.rejects(scope.replace({ ...next, credentialTag: 'd'.repeat(64) }), { code: 'stale' });
    assert.equal((await current(scope)).version.snapshotRevision, first.revision);
});

test('project switch, changed key, connection and token cannot mix local data', async t => {
    const { host, scope, storage } = fixture(t);
    assert.throws(() => host.open({ ...identity, maProjectId: '../unsafe' }, credential, () => {}));
    await publish(scope);
    const renamed = storage.saveBinding({ ...binding, key: 'NEW' }, storage.binding()?.revision);
    assert.equal((await current(scope)).version.bindingRevision, renamed.revision);
    const token = host.open(identity, 'b'.repeat(64), () => {});
    await assert.rejects(token.query({ kind: 'state' }), { code: 'access-check-required' });
    for (const change of [{ maProjectId: 'local-2' }, { jiraProjectId: '28' }, { connectionId: 'b'.repeat(64) }]) {
        const other = host.open({ ...identity, ...change }, credential, () => {});
        other.storage.saveBinding({ source: 'linked', key: 'NEW', name: 'Other', linkedRevision: 'v1' },
            other.storage.binding()?.revision);
        assert.equal((await other.query({ kind: 'state' })).status, 'missing');
        await publish(other, [{ ...issue(), projectId: other.storage.identity.jiraProjectId, summary: 'Other' }]);
        const { version } = await current(other);
        const detail = await other.query({ kind: 'issue', version, range, issueId: '1' });
        assert.equal(detail.status, 'issue');
        assert.equal(detail.issue.summary, 'Other');
        if (!('maProjectId' in change)) {
            await assert.rejects(scope.query({ kind: 'state' }), { code: 'namespace-mismatch' });
            storage.saveBinding(binding, storage.binding()?.revision);
            await assert.rejects(scope.query({ kind: 'state' }), { code: 'access-check-required' });
            await publish(scope);
        }
    }
});

test('durable issue denial survives failed replacement, network failure and restart, invalidates old pages and detail', async t => {
    const { storage, scope, start, host } = fixture(t);
    storage.savePreferences(prefs);
    const saved = await publish(scope, [issue(), issue(2)]);
    const old = await points(scope);
    storage.begin('check');
    storage.restrict('check', ['1']);
    await assert.rejects(current(scope), { code: 'access-check-required' });
    storage.finishCheck('check', { projectVerified: true, restoredIds: [] });
    await assert.rejects(scope.replace({ ...saved, runId: 'check' }), { code: 'restricted' });
    storage.finish('check', 'write-failed');
    await assert.rejects(scope.query({ kind: 'points', version: old.version, range, cursor: 1 }), { code: 'stale' });
    await assert.rejects(scope.query({ kind: 'issue', version: old.version, range, issueId: '1' }), { code: 'stale' });
    storage.begin('network');
    storage.finishCheck('network', 'temporary');
    await host.shutdown();
    const restart = start().open(identity, credential, () => {});
    const { items, settings, version } = await points(restart);
    assert.deepEqual(items.map(p => p.issueId), ['2']);
    const sample = buildSample(items, range, settings!.filters, settings!.visiblePercentiles);
    assert.equal(sample.kpis.completedIssues, 1);
    assert.equal(sample.percentiles[95], 20);
    await assert.rejects(restart.query({ kind: 'issue', range, version, issueId: '1' }), { code: 'restricted' });
    restart.storage.begin('restored');
    restart.storage.finishCheck('restored', { projectVerified: true, restoredIds: ['1'] });
    assert.equal((await points(restart)).items.length, 2);
    restart.storage.begin('lost');
    restart.storage.finishCheck('lost', 'project-denied');
    const blocked = start().open(identity, credential, () => {});
    await assert.rejects(current(blocked), { code: 'restricted' });
    assert.deepEqual(blocked.storage.preferences()?.completionIds, ['2', '3']);
});

test('failed denial cannot clear marker, missing or damaged state fails closed, repair requires a fresh snapshot', async t => {
    const { storage, scope, start, file } = fixture(t);
    await publish(scope);
    storage.begin('check');
    const failure = t.mock.method(fs, 'renameSync', () => { throw Error('private error'); });
    assert.throws(() => storage.restrict('check', ['1']), { code: 'write-failed' });
    failure.mock.restore();
    assert.throws(() => storage.finishCheck('check', 'temporary'), { code: 'stale' });
    const restart = start().open(identity, credential, () => {});
    await assert.rejects(current(restart), { code: 'access-check-required' });
    restart.storage.begin('retry');
    restart.storage.finishCheck('retry', 'temporary');
    await assert.rejects(current(restart), { code: 'access-check-required' });
    const path = file('state');
    fs.writeFileSync(path, '{');
    await assert.rejects(current(scope), { code: 'invalid-state' });
    assert.throws(() => storage.begin('another'), { code: 'invalid-state' });
    storage.begin('repair', true);
    storage.finishCheck('repair', { projectVerified: true, restoredIds: [] });
    await assert.rejects(current(scope), { code: 'access-check-required' });
    fs.unlinkSync(path);
    await assert.rejects(current(scope), { code: 'access-check-required' });
    await publish(scope);
    await current(scope);
});

test('restart reconciles runId after rename, ignores temporary remnants and never resumes interrupted attempts', async t => {
    const { file, scope, start } = fixture(t);
    const snapshot = prepare(scope);
    await scope.replace(snapshot);
    const restart = start().open(identity, credential, () => {});
    assert.equal((await current(restart)).attempt?.status, 'succeeded');
    prepare(restart);
    fs.writeFileSync(file() + '.tmp', '{');
    const interrupted = await current(start().open(identity, credential, () => {}));
    assert.equal(interrupted.attempt?.status, 'interrupted');
    assert.equal(interrupted.version.snapshotRevision, snapshot.revision);
});

test('final synchronous gate observes cancellation, disable, stale run, rebinding and read before rename', async t => {
    const { host, scope, file } = fixture(t);
    const first = await publish(scope);
    for (const action of ['cancel', 'disable', 'connection', 'new-run', 'binding', 'allow']) {
        const cancel = new AbortController();
        let admitted = false;
        const gated = host.open(identity, credential, phase => {
            if (phase !== 'publish') return;
            admitted = true;
            assert.equal(JSON.parse(fs.readFileSync(file(), 'utf8')).revision, first.revision);
            if (action === 'cancel') cancel.abort();
            if (action === 'disable' || action === 'connection') throw Error('changed');
            if (action === 'new-run') scope.storage.begin('new-run');
            if (action === 'binding') scope.storage.saveBinding({ ...binding, key: 'NEW' }, scope.storage.binding()?.revision);
        });
        const next = prepare(gated, [issue(2)]);
        const result = gated.replace(next, cancel.signal);
        if (action === 'allow') await result;
        else await assert.rejects(result, { code: action === 'cancel' ? 'cancelled' : 'stale' });
        assert.ok(admitted);
        assert.equal(JSON.parse(fs.readFileSync(file(), 'utf8')).revision, action === 'allow' ? next.revision : first.revision);
    }
});

test('ENOSPC, reserve, generic rename failure and post-rename durability uncertainty', async t => {
    const { scope, file, start, root } = fixture(t);
    const first = await publish(scope);
    const full = start(Number.MAX_SAFE_INTEGER).open(identity, credential, () => {});
    await assert.rejects(full.replace(prepare(full)), { code: 'no-space' });
    for (const code of ['ENOSPC', 'EIO']) {
        const next = prepare(scope);
        const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(Error(), { code }); });
        await assert.rejects(scope.replace(next), { code: code === 'ENOSPC' ? 'no-space' : 'write-failed' });
        rename.mock.restore();
        assert.equal((await current(scope)).version.snapshotRevision, first.revision);
    }
    const next = prepare(scope);
    const namespace = file().split('snapshot-').at(-1)!.slice(0, -5);
    const disk = new ScopedStore(root).analyticsSnapshot(namespace);
    const sync = fs.fsyncSync;
    const failure = t.mock.method(fs, 'fsyncSync', (fd: number) => {
        if (fs.fstatSync(fd).isDirectory()) throw Error();
        sync(fd);
    });
    const port = {
        read: disk.read,
        replace(value: unknown) {
            try { disk.replace(value, () => {}, disk.publish); }
            catch (error) {
                assert.ok(error instanceof PublishedWriteError);
                throw new AnalyticsError('durability-uncertain');
            }
        },
    };
    assert.deepEqual(replaceSnapshot(port, identity, next, scope.storage.state()!, credential),
        { revision: next.revision, durable: false });
    assert.throws(() => replaceSnapshot({ ...port, read: () => first }, identity, next, scope.storage.state()!, credential),
        { code: 'durability-uncertain' });
    failure.mock.restore();
    assert.equal((await current(scope)).version.snapshotRevision, next.revision);
});

test('UTF-8 limit at exactly 64 MiB stays confined to snapshot, oversized read is rejected before loading bytes', async t => {
    const { root, file, scope } = fixture(t);
    const store = new ScopedStore(root);
    assert.equal(analyticsSnapshotBytes, 67108864);
    const small = ['plugins', 'other', 'ordinary.json'];
    const chars = 'я'.repeat(524287);
    store.write(small, chars);
    assert.throws(() => store.write(small, chars + 'x'), /exceeds limit/);
    assert.equal(store.read(small), chars);
    const ns = 'f'.repeat(64);
    assert.throws(() => store.analyticsSnapshot('../' + ns));
    const disk = store.analyticsSnapshot(ns);
    const max = 'x'.repeat(analyticsSnapshotBytes - 4) + 'я';
    disk.replace(max, () => {}, disk.publish);
    assert.equal(disk.stat()?.size, BigInt(analyticsSnapshotBytes));
    assert.throws(() => disk.replace(max + 'a', () => {}, disk.publish), /exceeds limit/);
    assert.equal(disk.stat()?.size, BigInt(analyticsSnapshotBytes));
    assert.throws(() => store.read(['plugins', 'jira-analytics', 'snapshot-' + ns + '.json']));
    const read = t.mock.method(fs, 'readSync', () => assert.fail('oversize file read'));
    fs.truncateSync(join(root, 'plugins/jira-analytics/snapshot-' + ns + '.json'), analyticsSnapshotBytes + 1);
    assert.throws(disk.read, /Unsafe/);
    read.mock.restore();
    fs.unlinkSync(join(root, 'plugins/jira-analytics/snapshot-' + ns + '.json'));
    await publish(scope);
    fs.truncateSync(file(), analyticsSnapshotBytes + 1);
    await assert.rejects(current(scope), { code: 'too-large', message: 'Select a shorter date range.' });
});

test('one heavy operation globally, stale in-flight responses, cancellation and shutdown release the worker', async t => {
    const { scope, storage, start, host } = fixture(t);
    const second = start().open(identity, credential, () => {});
    await publish(scope);
    const reading = scope.query({ kind: 'state' });
    await assert.rejects(second.query({ kind: 'state' }), { code: 'busy' });
    storage.begin('revoked');
    await assert.rejects(reading, { code: 'stale' });
    storage.finishCheck('revoked', 'temporary');
    const cancel = new AbortController();
    const writing = scope.replace(prepare(scope, Array.from({ length: 2000 }, (_, i) => issue(i + 1))), cancel.signal);
    cancel.abort();
    await assert.rejects(writing, { code: 'cancelled' });
    await current(scope);
    const pending = scope.query({ kind: 'state' });
    const rejected = assert.rejects(pending, { code: 'cancelled' });
    await host.shutdown();
    await rejected;
    await assert.rejects(current(scope), { code: 'cancelled' });
    await current(second);
});

test('a worker exit before publication keeps the previous revision and allows another write', async t => {
    const { scope, storage, file } = fixture(t);
    storage.savePreferences(prefs);
    const first = await publish(scope);
    const before = fs.readFileSync(file());
    const replacement = prepare(scope, [issue(2)]);
    const send = Worker.prototype.postMessage;
    const crash = t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, message: object) {
        if ('snapshot' in message) void this.terminate();
        else send.call(this, message);
    });
    await assert.rejects(scope.replace(replacement), { code: 'write-failed' });
    crash.mock.restore();
    storage.finish(replacement.runId, 'write-failed');
    assert.deepEqual(fs.readFileSync(file()), before);
    assert.equal((await current(scope)).version.snapshotRevision, first.revision);
    assert.deepEqual((await points(scope)).items.map(item => item.issueId), ['1']);
    await publish(scope, [issue(3)]);
    assert.deepEqual((await points(scope)).items.map(item => item.issueId), ['3']);
});

for (const count of [2000, 10000]) test('isolated full snapshot and bounded pages for ' + count + ' synthetic issues', async t => {
    const { scope, storage, file } = fixture(t);
    storage.savePreferences(prefs);
    const issues = Array.from({ length: count }, (_, i) => {
        const row = issue(i + 1);
        row.summary = 'Synthetic '.repeat(30);
        row.events = Array.from({ length: 10 }, (_, j) => ({ historyId: String(j + 1), itemIndex: 0,
            atMs: (j + 1) * 5, fromId: j % 2 ? '2' : '1', toId: j === 9 ? '3' : j % 2 ? '1' : '2',
            fromLabel: 'Previous', toLabel: 'Next' }));
        return row;
    });
    const snapshot = prepare(scope, issues);
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    let peak = process.memoryUsage.rss();
    const monitor = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
    t.after(() => clearInterval(monitor));
    await wait(10);
    const start = performance.now();
    await scope.replace(snapshot);
    const written = performance.now();
    let { version } = await current(scope);
    const read = performance.now();
    let cursor = 0;
    const seen = new Set();
    do {
        const response = await scope.query({ kind: 'points', version, range, cursor });
        assert.equal(response.status, 'points');
        assert.ok(response.items.length <= 500 && Buffer.byteLength(JSON.stringify(response.items)) <= 131072);
        for (const p of response.items) seen.add(p.issueId);
        cursor = response.nextCursor ?? 0;
        version = response.version;
    } while (cursor);
    const done = performance.now();
    await wait(10);
    delay.disable();
    const bytes = fs.statSync(file()).size;
    assert.ok(bytes > 1048576);
    assert.equal(seen.size, count);
    t.diagnostic(JSON.stringify({ count, bytes, writeMs: Math.round(written - start), readMs: Math.round(read - written),
        pointsMs: Math.round(done - read), maxDelayMs: delay.max / 1e6, peakRssMiB: Math.round(peak / 1048576) }));
});

test('reading during replacement returns one whole published revision, with As of and exclusions', async t => {
    const { scope, storage } = fixture(t);
    storage.savePreferences(prefs);
    const previous = await publish(scope);
    const next = prepare(scope, [issue(2), issue(3)]);
    Object.assign(next.coverage, { checkedAtMs: 49, excluded: { 'incomplete-issue-history': 1 }, candidates: 3 });
    const writing = scope.replace(next);
    const reading = current(scope);
    await writing;
    const state = await reading;
    assert.notEqual(state.version.snapshotRevision, previous.revision);
    assert.equal(state.version.snapshotRevision, next.revision);
    const result = await points(scope);
    assert.equal(result.coverage.state, 'as-of');
    assert.deepEqual(result.coverage.uncheckedTail, { startMs: 49, endMs: 100 });
    assert.equal(result.excluded['incomplete-issue-history'], 1);
    assert.deepEqual(result.items.map(item => item.issueId), ['2', '3']);
});

test('exhausting the small denial list closes the namespace, no partial list is stored', async t => {
    const { scope, storage, file } = fixture(t);
    await publish(scope);
    storage.begin('many');
    storage.restrict('many', Array.from({ length: 31000 }, (_, i) => String(i).padStart(32, '0')));
    storage.finishCheck('many', 'temporary');
    assert.ok(fs.statSync(file('state')).size < 1048576);
    assert.ok(storage.state()?.restricted);
    await assert.rejects(current(scope), { code: 'access-check-required' });
});

test('changing preferences before replacement or disabling on return invalidates the operation', async t => {
    const { host, scope, storage } = fixture(t);
    const first = await publish(scope);
    const pending = prepare(scope);
    storage.savePreferences(prefs);
    await assert.rejects(scope.replace(pending), { code: 'stale' });
    const disabled = host.open(identity, credential, phase => {
        if (phase === 'return') throw Error('disabled');
    });
    await assert.rejects(current(disabled), { code: 'stale' });
    const enabled = host.open(identity, credential, () => {});
    assert.equal((await current(enabled)).version.snapshotRevision, first.revision);
});
