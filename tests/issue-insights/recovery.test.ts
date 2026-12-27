import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, readFileSync, renameSync, symlinkSync, truncateSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openInsightsStore } from '../../src/server/issue-insights-storage';
import { begin, fixture, Host, issue, key, ok, save, signal, sqliteTest, start, temp } from './fixture';

function sql(file: string, statement: string) {
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try { db.exec(statement); } finally { db.close(); }
}

test('disabled and read-only opens leave root untouched', async t => {
    const root = temp(t), host = new Host();
    assert.deepEqual(await openInsightsStore({ root, host, readOnly: true, create: true }), { ok: false, code: 'read-only' });
    assert.equal(existsSync(join(root, 'settings')), false);
});

sqliteTest('missing, replaced, truncated and newer files are never silently reset', async t => {
    const { file, root, host, store } = await fixture(t);
    await store.close();
    const open = () => openInsightsStore({ root, host, create: true });
    sql(file, 'pragma user_version=9');
    const before = readFileSync(file);
    assert.deepEqual(await open(), { ok: false, code: 'unsupported' });
    assert.deepEqual(readFileSync(file), before);
    renameSync(file, file + '.old');
    assert.deepEqual(await open(), { ok: false, code: 'missing' });
    assert.equal(existsSync(file), false);
    for (const link of [linkSync, symlinkSync]) {
        link(file + '.old', file);
        assert.equal((await open()).ok, false);
        unlinkSync(file);
    }
    renameSync(file + '.old', file);
    truncateSync(file, 12);
    assert.deepEqual(await open(), { ok: false, code: 'corrupt' });
    assert.equal(readFileSync(file).length, 12);
});

sqliteTest('online snapshot opens separately after deletion and missing index is repairable', async t => {
    const { store, file, reopen } = await fixture(t);
    const copy = temp(t);
    await save(store);
    const before = await ok(store.getIssueHistory(issue));
    await ok(store.backup({ signal, destination: copy }));
    await ok(store.deleteMeetingData({ signal, mid: 'm' }));
    await store.close();
    sql(file, 'DROP INDEX by_issue');
    const s = await reopen(undefined, true);
    assert.equal((await ok(s.rebuildIndex({ signal }))).integrity, 'ok');
    assert.deepEqual((await ok(s.getIssueHistory(issue))).items, []);
    const restored = await reopen(copy);
    await ok(restored.checkIntegrity({ signal }));
    assert.deepEqual(await ok(restored.getIssueHistory(issue)), before);
});

sqliteTest('SIGKILL with spilled pages restores prior success, interrupts running attempt without replay', async t => {
    const { store, file, reopen } = await fixture(t);
    const { saved } = await save(store);
    await start(store, begin('m', 2));
    await store.close();
    const crash = spawnSync(process.execPath, ['-e', `
        const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
        db.exec("PRAGMA foreign_keys=ON;PRAGMA cache_size=2;BEGIN IMMEDIATE;DELETE FROM meeting;CREATE TABLE spill(x);INSERT INTO spill VALUES(zeroblob(524288))");
        process.kill(process.pid,'SIGKILL');`, file]);
    assert.equal(crash.signal, 'SIGKILL');
    assert.ok(existsSync(file + '-journal'));
    const s = await reopen();
    const state = await ok(s.getProcessingState(key));
    assert.deepEqual(state.saved, saved);
    assert.equal(state.latest?.status, 'interrupted');
    assert.equal((await ok(s.getIssueHistory(issue))).items.length, 1);
});

sqliteTest('publication denied at commit rolls back the replacement, loss after commit allows exact replay', async t => {
    const { store: s, host, reopen } = await fixture(t);
    const { saved } = await save(s);
    const cmd = { ...await start(s, begin('m', 2)), expectedPreviousRun: saved.run };
    const grant = host.authorize.bind(host);
    host.authorize = (a, phase) => phase === 'commit' ? null : grant(a, phase);
    assert.deepEqual(await s.saveMeetingResult(cmd), { ok: false, code: 'denied' });
    assert.deepEqual((await ok(s.getProcessingState(key))).saved, saved);
    host.authorize = grant;
    const next = { ...await start(s, begin('m', 4)), expectedPreviousRun: saved.run };
    host.authorize = (a, phase) => phase === 'return' ? null : grant(a, phase);
    assert.deepEqual(await s.saveMeetingResult(next), { ok: false, code: 'denied' });
    host.authorize = grant;
    const reopened = await reopen();
    assert.equal((await ok(reopened.saveMeetingResult(next))).action, 'existing');
    assert.equal((await ok(reopened.getProcessingState(key))).rev, 6);
});

sqliteTest('queue bounded, admission revoked during await, cancellation, disk reserve and drain', async t => {
    const { store, host } = await fixture(t);
    await save(store);
    host.space = false;
    assert.deepEqual(await store.beginAttempt(begin('m', 2)), { ok: false, code: 'space' });
    const read = store.getIssueHistory(issue);
    host.permissions = [];
    assert.deepEqual(await read, { ok: false, code: 'denied' });
    host.permissions = [key.access];
    const c = new AbortController();
    const queue = Array.from({ length: 40 }, () => store.getIssueHistory({ ...issue, signal: c.signal }));
    c.abort();
    await store.close();
    const replies = await Promise.all(queue);
    assert.ok(replies.some(x => !x.ok && x.code === 'busy'));
    assert.ok(replies.every(x => !x.ok && ['busy', 'cancelled', 'stopping'].includes(x.code)));
    assert.deepEqual(await store.getProcessingState(key), { ok: false, code: 'stopping' });
});

test('module runtime policy excludes early 22 and 23 independently of main application engines', t => {
    temp(t);
    const { compatible } = require('../../src/infrastructure/storage/issue-insights/database');
    for (const v of ['21.9.0', '22.0.0', '22.15.9', '23.7.0']) assert.equal(compatible(v), false);
    for (const v of ['22.16.0', '23.8.0', '24.0.0']) assert.equal(compatible(v), true);
});

sqliteTest('migration abort rolls back DDL, application identity and version together', t => {
    const { configure } = require('../../src/infrastructure/storage/issue-insights/schema');
    const db = new (require('node:sqlite').DatabaseSync)(join(temp(t), 'migration.sqlite'));
    try {
        // Force a name conflict halfway through the initial migration on a disposable fixture.
        db.exec('CREATE TABLE observation(keep INTEGER); INSERT INTO observation VALUES(42)');
        assert.throws(() => configure(db, true, false));
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
        assert.equal(db.prepare('PRAGMA application_id').get().application_id, 0);
        assert.equal(db.prepare('SELECT keep FROM observation').get().keep, 42);
        assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='meeting'").get().n, 0);
    } finally { db.close(); }
});

sqliteTest('partial evidence failure rolls back every relation and preserves last successful result', async t => {
    const { store, file, reopen } = await fixture(t);
    const { saved } = await save(store);
    const cmd = await start(store, begin('m', 2));
    await store.close();
    const db = new (require('node:sqlite').DatabaseSync)(file);
    const { Repository } = require('../../src/infrastructure/storage/issue-insights/repository');
    const { source } = require('./fixture');
    const { signal: ignored, ...p } = cmd;
    try {
        db.exec(`PRAGMA foreign_keys=ON;
            CREATE TEMP TRIGGER fail_second BEFORE INSERT ON evidence WHEN NEW.pos=1
            BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`);
        const repo = new Repository({ db, check: () => 0, space: () => { } });
        assert.throws(() => repo.execute({ op: 'saveMeetingResult', p: { ...p, expectedPreviousRun: saved.run } },
            { generation: '1', issueIds: [issue.issueId], current: p.input, source, now: 12 }, () => { }), /fixture failure/);
        assert.equal(db.prepare('SELECT count(*) n FROM evidence').get().n, 2);
    } finally { db.close(); }
    const s = await reopen();
    const d = await ok(s.getMeetingResult(key));
    assert.deepEqual(d.saved, saved);
    assert.equal(d.latest?.status, 'failed');
    assert.equal(d.fresh.state, 'current');
});

sqliteTest('cancelled publish before dispatch has a terminal attempt and no success', async t => {
    const { store } = await fixture(t);
    const cmd = await start(store);
    assert.deepEqual(await store.saveMeetingResult({ ...cmd, signal: AbortSignal.abort() }), { ok: false, code: 'cancelled' });
    const state = await ok(store.getProcessingState(key));
    assert.equal(state.latest?.status, 'cancelled');
    assert.equal(state.saved, null);
});

sqliteTest('unexpected worker exit releases pending requests and rejects new work', async t => {
    const root = temp(t), host = new Host(), termination = new AbortController();
    const s = await ok(openInsightsStore({ root, host, create: true, terminate: termination.signal }));
    const pending = [s.getIssueHistory(issue), s.getIssueHistory(issue)];
    termination.abort();
    await s.close();
    assert.equal((await Promise.all(pending))[1].ok, false);
    assert.deepEqual(await s.beginAttempt(begin()), { ok: false, code: 'stopping' });
    const next = await ok(openInsightsStore({ root, host }));
    await next.close();
});

sqliteTest('missing marker during operation and forged journal fail closed', async t => {
    const { store, root, file, host } = await fixture(t);
    const marker = join(root, 'settings', 'issue-insights.json');
    renameSync(marker, marker + '.saved');
    assert.deepEqual(await store.beginAttempt(begin()), { ok: false, code: 'corrupt' });
    await store.close();
    renameSync(marker + '.saved', marker);
    symlinkSync(marker, file + '-journal');
    assert.deepEqual(await openInsightsStore({ root, host }), { ok: false, code: 'corrupt' });
});

sqliteTest('an existing open store prevents recovery of live attempts by another worker', async t => {
    const { store, root, host } = await fixture(t);
    await start(store);
    assert.deepEqual(await openInsightsStore({ root, host }), { ok: false, code: 'busy' });
    assert.equal((await ok(store.getProcessingState(key))).latest?.status, 'running');
});

sqliteTest('index repair is explicit and the candidate data survives recreation', async t => {
    const { store, file, root, host, reopen } = await fixture(t);
    await save(store);
    const expected = await ok(store.getIssueHistory(issue));
    await store.close();
    sql(file, 'DROP INDEX by_issue');
    assert.deepEqual(await openInsightsStore({ root, host }), { ok: false, code: 'corrupt' });
    const s = await reopen(root, true);
    await ok(s.rebuildIndex({ signal }));
    assert.deepEqual(await ok(s.getIssueHistory(issue)), expected);
});

sqliteTest('ENOSPC during source admission aborts and allows a later clean attempt', async t => {
    const { store, host } = await fixture(t);
    const { saved } = await save(store);
    const cmd = await start(store, begin('m', 2));
    host.source = () => { throw Object.assign(Error('private'), { code: 'ENOSPC' }); };
    assert.deepEqual(await store.saveMeetingResult({ ...cmd, expectedPreviousRun: saved.run }), { ok: false, code: 'space' });
    const st = await ok(store.getProcessingState(key));
    assert.equal(st.latest?.error, 'space');
    assert.deepEqual(st.saved, saved);
    await ok(store.beginAttempt(begin('m', 4)));
});

test('unsupported runtime fails worker initialization before creating any files', async t => {
    const root = temp(t);
    const { Worker } = await import('node:worker_threads');
    const entry = require.resolve('../../src/server/issue-insights-worker');
    const worker = new Worker(`
        Object.defineProperty(process.versions,'node',{value:'22.12.0'});
        require(${JSON.stringify(entry)});
    `, { eval: true, workerData: { root, create: true }, execArgv: entry.endsWith('.ts') ? ['--require','tsx/cjs'] : [] });
    const replies: unknown[] = [];
    worker.on('message', reply => replies.push(reply));
    await new Promise<void>((resolve, reject) => {
        worker.once('exit', () => resolve());
        worker.once('error', reject);
    });
    assert.deepEqual(replies, [{ type: 'error', code: 'unsupported' }]);
    assert.equal(existsSync(join(root, 'settings')), false);
    assert.equal(existsSync(join(root, 'plugins')), false);
});

sqliteTest('revocation after begin commit closes only the new attempt before returning denial', async t => {
    const { host, store } = await fixture(t);
    const original = host.authorize.bind(host);
    host.authorize = (access, phase) => phase === 'return' ? null : original(access, phase);
    assert.deepEqual(await store.beginAttempt(begin()), { ok: false, code: 'denied' });
    host.authorize = original;
    const state = await ok(store.getProcessingState(key));
    assert.equal(state.latest?.status, 'failed');
    assert.equal(state.latest?.error, 'denied');
    assert.equal((await ok(store.beginAttempt(begin('m', state.rev)))).action, 'started');
});

sqliteTest('SQLite page limit returns SQLITE_FULL and rolls back replacement without exhausting the system disk', async t => {
    const { store, file, reopen } = await fixture(t);
    const { saved } = await save(store);
    const cmd = await start(store, begin('m', 2));
    await store.close();
    const db = new (require('node:sqlite').DatabaseSync)(file);
    const { Repository } = require('../../src/infrastructure/storage/issue-insights/repository');
    const { codeOf } = require('../../src/infrastructure/storage/issue-insights/errors');
    const { source } = require('./fixture');
    const { signal: ignored, ...p } = cmd;
    try {
        db.exec('PRAGMA foreign_keys=ON; PRAGMA max_page_count=' + db.prepare('PRAGMA page_count').get().page_count);
        const repo = new Repository({ db, check: () => 0, space() {} });
        const observations = Array.from({ length: 80 }, (_, i) =>
            ({ ...p.packet.observations[0], oid: 'o' + i, body: 'x'.repeat(3000) + i }));
        assert.throws(() => repo.execute({ op: 'saveMeetingResult', p: { ...p, expectedPreviousRun: saved.run,
            packet: { ...p.packet, observations } } },
        { generation: '1', issueIds: [issue.issueId], current: p.input, source, now: 12 }, () => {}),
        (error: unknown) => codeOf(error) === 'space');
    } finally { db.close(); }
    const result = await ok((await reopen()).getMeetingResult(key));
    assert.deepEqual(result.saved, saved);
    assert.equal(result.latest?.error, 'space');
});
