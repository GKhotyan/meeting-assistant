import assert from 'node:assert/strict';
import { closeSync, existsSync, readFileSync, renameSync, writeFileSync, readdirSync, symlinkSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { InsightSources } from '../../src/server/issue-insights-sources';
import { ownDirectory } from '../../src/infrastructure/storage/ownership';
import { analytics, archive, plugin, prepared, provision, task } from './application';
import { candidate, ok, signal, sqliteTest, temp } from './fixture';

function setup(t: TestContext) {
    const root = temp(t);
    const files = archive(root);
    const app = files.start();
    t.after(() => app.services.close());
    return { ...app, ...files, root };
}

function update(path: string, change: (data: any) => void) {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    change(value);
    writeFileSync(path, JSON.stringify(value));
}

sqliteTest('PIM-1234 through composition, local permissions, five meetings, restart, source change, move and disabled purge', async t => {
    const app = setup(t);
    const { project, other, mids, createdMs, dirs, jira, file } = app;
    await app.services.ready;
    assert.equal(app.plugins.get(plugin).status, 'disabled');
    assert.equal(existsSync(file), false);
    const first = await provision(app, project);
    const calls = jira.calls.length;
    for (const mid of mids) await ok(app.api.saveMeetingResult(await prepared(app.api, first, mid)));
    const query = { access: first, issueId: task, signal };
    const before = await ok(app.api.getIssueHistory(query));
    assert.deepEqual(before.items.map(x => [x.mid, x.spokenMs, x.body]),
        mids.map((m, i) => [m, createdMs(i) + 100, 'Observation ' + m]));
    await app.services.close();
    const { services, api, controller, plugins } = app.start();
    t.after(() => services.close());
    await services.ready;
    assert.equal((await api.getIssueHistory(query)).ok, false);
    query.access = await ok(api.access(project, signal));
    assert.deepEqual(await ok(api.getIssueHistory(query)), before);
    update(join(dirs[0], 'transcription.json'), x => { x.transcript.provider = 'deepgram'; });
    assert.equal((await ok(api.getIssueHistory(query))).items.length, 5);
    update(join(dirs[0], 'transcription.json'), x => { x.transcript.segments[0].end += 1; });
    const history = () => ok(api.getIssueHistory({ ...query, includeStale: true }));
    assert.deepEqual((await history()).items[0].fresh, { state: 'stale', reasons: ['transcript'] });
    assert.equal((await ok(api.getIssueHistory(query))).items.length, 4);
    controller.setProject(mids[3], other);
    assert.deepEqual((await history()).items.map(x => x.mid), [mids[0], mids[1], mids[2], mids[4]]);
    app.rules[0].projectId = other;
    assert.equal((await history()).items.length, 3);
    app.rules[0].projectId = project;
    const media = await services.cleanup.preview({ days: 1, types: ['audio'], protectAudio: true }, createdMs(1000));
    assert.equal((await services.cleanup.execute(media.token, createdMs(1000))).deletedFiles, 5);
    assert.deepEqual((await ok(api.getIssueHistory(query))).items.map(x => x.spokenMs),
        [1, 2, 4].map(i => createdMs(i) + 100));
    await plugins.setEnabled(plugin, false);
    assert.equal((await api.getIssueHistory(query)).ok, false);
    await services.deleteMeeting(mids[2]);
    assert(!existsSync(dirs[2]));
    const lock = ownDirectory(join(app.root, 'plugins', plugin));
    closeSync(lock);
    await plugins.setEnabled(plugin, true);
    assert.equal((await api.getIssueHistory(query)).ok, false);
    query.access = await ok(api.access(project, signal));
    assert.deepEqual((await history()).items.map(x => x.mid), [mids[0], mids[1], mids[4]]);
    assert.equal(jira.calls.length, calls);
    assert.deepEqual(services.llmUsage.snapshot().models, []);
});

sqliteTest('same issue key remains isolated across projects, accounts, site changes and activation epochs', async t => {
    const app = setup(t);
    const { project, other, mids, api, controller, plugins, connection, jira } = app;
    const a = await provision(app, project);
    const query = { access: a, issueId: task, signal };
    await ok(api.saveMeetingResult(await prepared(api, a, mids[0])));
    assert.equal((await api.getIssueHistory({ ...query, access: { ...a, scope: { ...a.scope, localProject: other } } })).ok, false);
    controller.setProject(mids[1], other);
    controller.setProject(mids[3], other);
    const b = await provision(app, other);
    assert.equal((await ok(api.getIssueHistory({ ...query, access: b }))).items.length, 0);
    await ok(api.saveMeetingResult(await prepared(api, b, mids[3])));
    assert.deepEqual((await ok(api.getIssueHistory(query))).items.map(x => x.mid), [mids[0]]);
    await plugins.setEnabled(analytics, false);
    assert.equal((await api.getIssueHistory(query)).ok, false);
    await plugins.setEnabled(analytics, true);
    assert.equal((await api.getIssueHistory(query)).ok, false);
    const valid = await ok(api.access(project, signal));
    const read = api.getIssueHistory({ ...query, access: valid });
    connection.save({ ...jira.connection, apiToken: 'rotated-fixture' });
    assert.deepEqual(await read, { ok: false, code: 'denied' });
    assert.equal((await api.access(project, signal)).ok, false);
    connection.save({ ...jira.connection, baseUrl: 'https://other.atlassian.net' });
    assert.equal((await api.access(project, signal)).ok, false);
    const changed = await provision(app, project);
    assert.notEqual(changed.scope.scopeRev, a.scope.scopeRev);
    assert.deepEqual((await ok(api.getIssueHistory({ ...query, access: changed }))).items, []);
    connection.save(jira.connection);
    assert.equal((await api.access(project, signal)).ok, false);
});

sqliteTest('issue access, stale revisions, checking, revoked IDs, changed snapshot and pending mentions', async t => {
    const app = setup(t);
    const { project, mids, api, root } = app;
    const access = await provision(app, project);
    const data = await prepared(api, access, mids[0]);
    const link = data.packet.mentions[0].resolution;
    data.packet.mentions[0].resolution = { ...link, verifiedKey: 'OTHER-1234' } as typeof link;
    assert.equal((await api.saveMeetingResult(data)).ok, false);
    data.packet.mentions[0].resolution = candidate;
    await ok(api.saveMeetingResult(data));
    const query = { access, issueId: task, signal };
    assert.deepEqual((await ok(api.getIssueHistory(query))).items, []);
    assert.equal((await ok(api.getMeetingResult({ access, mid: mids[0], signal }))).original?.mentions[0].resolution.link, 'candidate');
    await ok(api.saveMeetingResult(await prepared(api, access, mids[1])));
    const dir = join(root, 'plugins', analytics);
    const find = (prefix: string) => join(dir, readdirSync(dir).find(x => x.startsWith(prefix))!);
    const state = find('state-'), snapshot = find('snapshot-');
    const read = api.getIssueHistory(query);
    update(snapshot, x => { x.revision = 'replacement'; });
    assert.equal((await read).ok, false);
    const next = await ok(api.access(project, signal));
    assert.equal(next.snapshotRev, 'replacement');
    const write = api.saveMeetingResult(await prepared(api, next, mids[2]));
    update(state, x => { x.checking = true; x.revision = 'pending'; });
    assert.equal((await write).ok, false);
    assert.equal((await api.access(project, signal)).ok, false);
    update(state, x => { x.checking = false; x.denied = [task]; x.revision = 'revoked'; });
    const denied = await ok(api.access(project, signal));
    assert.equal((await api.getIssueHistory({ ...query, access: denied })).ok, false);
    assert.equal((await api.getMeetingResult({ access: denied, mid: mids[1], signal })).ok, false);
    update(state, x => { x.restricted = true; });
    assert.equal((await api.access(project, signal)).ok, false);
});

sqliteTest('busy admission, source changes and the gap between purge and final deletion', async t => {
    const app = setup(t);
    const { api, services, mids, project, dirs, controller } = app;
    const access = await provision(app, project);
    const mid = mids[0];
    const command = await prepared(api, access, mid);
    const write = api.saveMeetingResult(command);
    await assert.rejects(services.deleteMeeting(mid), { status: 409 });
    await ok(write);
    const next = await prepared(api, access, mid);
    const changed = api.saveMeetingResult({ ...next, expectedRev: 2, expectedPreviousRun: command.run });
    update(join(dirs[0], 'transcription.json'), x => { x.transcript.text += ' changed'; });
    assert.equal((await changed).ok, false);
    const state = await ok(api.getProcessingState({ access, mid, signal }));
    assert.equal(state.saved?.run, command.run);
    assert.equal(state.fresh.state, 'stale');
    const deletion = services.deleteMeeting(mid);
    const duplicate = assert.rejects(services.deleteMeeting(mid), { status: 409 });
    assert.equal((await api.saveMeetingResult(command)).ok, false);
    const busy = t.mock.method(services.transcriptions, 'isRunning', () => true);
    await assert.rejects(deletion, { status: 409 });
    await duplicate;
    busy.mock.restore();
    assert(controller.hasSession(mid));
    assert.equal((await ok(api.getProcessingState({ access, mid, signal }))).saved, null);
    await services.deleteMeeting(mid);
    assert(!existsSync(dirs[0]));
    assert.equal((await api.saveMeetingResult(command)).ok, false);

    const removing = services.deleteMeeting(mids[1]);
    renameSync(dirs[1], dirs[1] + '.moved');
    await assert.rejects(removing, { status: 409 });
    renameSync(dirs[1] + '.moved', dirs[1]);
    await services.deleteMeeting(mids[1]);
});

sqliteTest('unsafe plugin JSON is rejected before SQL, broken markers and unavailable ownership keep the folder', async t => {
    const app = setup(t);
    const { root, project, api, plugins, services, mids, dirs, file, marker } = app;
    const access = await provision(app, project);
    const data = await prepared(api, access, mids[0]);
    await ok(api.saveMeetingResult(data));
    const { meetingDataKeys } = await import('../../src/plugins');
    const { mkdirSync } = await import('node:fs');
    const key = meetingDataKeys(mids[0], [])[0];
    const directory = join(root, 'plugins', key.plugin);
    mkdirSync(directory);
    const unsafe = join(directory, key.keys[0] + '.json');
    symlinkSync(file, unsafe);
    const remove = () => services.deleteMeeting(mids[0]);
    await assert.rejects(remove(), { status: 503 });
    unlinkSync(unsafe);
    assert.equal((await ok(api.getIssueHistory({ access, signal, issueId: task }))).items.length, 1);
    await plugins.setEnabled(plugin, false);
    const lock = ownDirectory(join(root, 'plugins', plugin));
    try {
        await assert.rejects(remove(), { status: 503 });
        assert.equal((await plugins.setEnabled(plugin, true)).status, 'error');
    } finally { closeSync(lock); }
    for (const path of [marker, file]) {
        renameSync(path, path + '.hold');
        await assert.rejects(remove(), { status: 503 });
        assert.equal((await plugins.setEnabled(plugin, true)).status, 'error');
        assert(!existsSync(path));
        assert(existsSync(dirs[0]));
        renameSync(path + '.hold', path);
    }
    assert.equal((await plugins.setEnabled(plugin, true)).status, 'active');
    await remove();
    assert(!existsSync(dirs[0]));
});

sqliteTest('startup and shutdown with degraded, missing, locked or corrupt storage never reset files', async t => {
    const app = setup(t);
    const { file, services, start, plugins, mids, dirs, marker } = app;
    await services.ready;
    await services.deleteMeeting(mids[4]);
    assert(!existsSync(file) && !existsSync(marker));
    await plugins.setEnabled(plugin, true);
    await services.close();
    const before = readFileSync(file);
    const readOnly = start({ readOnly: 'synthetic read-only startup' });
    await readOnly.services.ready;
    assert.notEqual(readOnly.plugins.get(plugin).status, 'active');
    await assert.rejects(readOnly.services.deleteMeeting(mids[0]), { status: 409 });
    await readOnly.services.close();
    assert.deepEqual(readFileSync(file), before);
    renameSync(file, file + '.hold');
    renameSync(marker, marker + '.hold');
    const missing = start();
    await missing.services.ready;
    assert.equal(missing.plugins.get(plugin).status, 'error');
    assert(!existsSync(file));
    await missing.services.close();
    renameSync(marker + '.hold', marker);
    writeFileSync(file, 'invalid database'.repeat(20), { mode: 0o600 });
    const corrupt = start();
    await corrupt.services.ready;
    assert.equal(corrupt.plugins.get(plugin).status, 'error');
    assert.equal(corrupt.services.transcriptions.get(mids[0]).status, 'completed');
    assert.equal((await corrupt.plugins.setEnabled('transcript-statistics', true)).status, 'active');
    await assert.rejects(corrupt.services.deleteMeeting(mids[0]), { status: 503 });
    assert.equal(readFileSync(file, 'utf8'), 'invalid database'.repeat(20));
    assert(existsSync(dirs[0]));
    await corrupt.services.close();
});

sqliteTest('configured reserve gates publication but never prevents deletion or storage accounting', async t => {
    const app = setup(t);
    const { services, project, api, mids, start, file } = app;
    const access = await provision(app, project);
    await ok(api.saveMeetingResult(await prepared(api, access, mids[0])));
    assert.equal((await services.measureStorage()).pluginResultBytes, statSync(file).size);
    await services.close();
    const low = start({ policy: { minimumFreeBytes: 2 ** 50, finalizationReserveBytes: 4096 } });
    t.after(() => low.services.close());
    await low.services.ready;
    const ticket = await ok(low.api.access(project, signal));
    assert.deepEqual(await low.api.saveMeetingResult(await prepared(low.api, ticket, mids[1])), { ok: false, code: 'space' });
    await low.services.deleteMeeting(mids[0]);
    await low.plugins.setEnabled(plugin, false);
    for (const mid of mids.slice(1)) await low.services.deleteMeeting(mid);
    writeFileSync(file + '-wal', 'wal');
    writeFileSync(file + '-journal', 'journal');
    symlinkSync(file, file + '-shm');
    const usage = await low.services.measureStorage();
    assert.equal(usage.pluginResultBytes, statSync(file).size);
    assert.equal(usage.temporaryBytes, 10);
    assert.equal(readFileSync(file + '-journal', 'utf8'), 'journal');
});

sqliteTest('no transcript fallback on unsafe files, missing audio has no inferred time, shutdown drains work', async t => {
    const app = setup(t);
    const { api, project, services, mids, dirs, root } = app;
    const access = await provision(app, project);
    const mid = mids[0];
    const key = { mid, access, signal };
    const transcript = join(dirs[0], 'transcription.json');
    update(join(dirs[0], 'session.json'), x => { x.files = []; });
    unlinkSync(join(dirs[0], 'audio.webm'));
    const request = await prepared(api, access, mid);
    assert.equal(request.packet.observations[0].evidence[0].audioStartMs, null);
    request.packet.observations[0].evidence[0].quote = 'wrong source';
    assert.deepEqual(await api.saveMeetingResult(request), { ok: false, code: 'invalid' });
    await ok(api.saveMeetingResult({ ...await prepared(api, access, mid), expectedRev: 2 }));
    const history = () => api.getIssueHistory({ access, issueId: task, signal, includeStale: true });
    assert.equal((await ok(history())).items[0].spokenMs, null);
    renameSync(transcript, transcript + '.hold');
    symlinkSync(transcript + '.hold', transcript);
    assert.equal((await api.getMeetingResult(key)).ok, false);
    assert.deepEqual((await ok(history())).items, []);
    const pending = Array.from({ length: 10 }, history);
    const closed = services.close();
    assert((await Promise.all(pending)).every(r => !r.ok));
    await closed;
    closeSync(ownDirectory(join(root, 'plugins', plugin)));
    assert.equal((await history()).ok, false);
});

sqliteTest('disabled node:sqlite fails only activation and prevents an incomplete DELETE', async t => {
    const { spawnSync } = await import('node:child_process');
    const { services, plugins, file, root, dirs } = setup(t);
    await plugins.setEnabled(plugin, true);
    await services.close();
    const before = readFileSync(file);
    const composition = require.resolve('../../src/server/composition');
    const controller = require.resolve('../../src/core/meetings/controller');
    const child = spawnSync(process.execPath, ['--no-experimental-sqlite',
        ...(composition.endsWith('.ts') ? ['--require', 'tsx/cjs'] : []), '-e', `
        const assert = require('node:assert/strict');
        const { Controller } = require(${JSON.stringify(controller)});
        const { composeServices } = require(${JSON.stringify(composition)});
        (async () => {
            const c = new Controller(process.argv[1], () => assert.fail());
            const s = composeServices(c);
            await s.ready;
            assert.equal(s.plugins.get('issue-insights').status, 'error');
            assert.equal(c.list().length, 5);
            await assert.rejects(s.deleteMeeting(c.list()[0].id), { status: 503 });
            await s.close();
        })().catch(e => { console.error(e); process.exitCode = 1; });
    `, root], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(readFileSync(file), before);
    assert(dirs.every(dir => existsSync(dir)));
});

sqliteTest('publication rechecks the transcript after collecting evidence and before committing the replacement', async t => {
    const original = InsightSources.prototype.source;
    let change = false;
    const app = archive(temp(t));
    const mid = app.mids[0];
    t.mock.method(InsightSources.prototype, 'source', function (this: InsightSources, ...args: Parameters<typeof original>) {
        const input = original.apply(this, args);
        if (change) update(join(app.dirs[0], 'transcription.json'), x => { x.transcript.segments[0].start = 0; });
        return input;
    });
    const instance = app.start();
    t.after(() => instance.services.close());
    const { api } = instance;
    const access = await provision(instance, app.project);
    const first = await prepared(api, access, mid);
    await ok(api.saveMeetingResult(first));
    const next = await prepared(api, access, mid);
    change = true;
    const result = await api.saveMeetingResult({ ...next, expectedRev: 2, expectedPreviousRun: first.run });
    assert.deepEqual(result, { ok: false, code: 'stale' });
    const state = await ok(api.getProcessingState({ access, mid, signal }));
    assert.equal(state.latest?.status, 'failed');
    assert.equal(state.saved?.run, first.run);
    assert.equal(state.fresh.state, 'stale');
});

sqliteTest('page checks only selected meetings, unassigned meetings disappear and disabled purge removes all scopes', async t => {
    const app = setup(t);
    const { project, other, mids, controller, api, services, plugins, file } = app;
    const access = await provision(app, project);
    const mid = mids[0];
    for (const id of [mid, mids[3]]) await ok(api.saveMeetingResult(await prepared(api, access, id)));
    const query = { access, issueId: task, signal };
    const list = t.mock.method(controller, 'list', () => assert.fail('Unexpected full archive read'));
    const checks = t.mock.method(controller, 'verifiedRecording');
    const page = await ok(api.getIssueHistory({ ...query, limit: 1 }));
    assert.deepEqual(checks.mock.calls.map(c => c.arguments[0]), [mid]);
    assert(page.next);
    list.mock.restore();
    checks.mock.restore();
    controller.setProject(mid, null);
    assert.equal((await api.getIssueHistory({ ...query, cursor: page.next, limit: 1 })).ok, false);
    assert.equal((await api.prepare({ access, mid, signal })).ok, false);
    assert.deepEqual((await ok(api.getIssueHistory(query))).items.map(i => i.mid), [mids[3]]);
    controller.setProject(mid, other);
    const second = await provision(app, other);
    assert.deepEqual((await ok(api.getIssueHistory({ ...query, access: second }))).items, []);
    await ok(api.saveMeetingResult(await prepared(api, second, mid)));
    await plugins.setEnabled(plugin, false);
    const { DatabaseSync } = await import('node:sqlite');
    function rows() {
        const db = new DatabaseSync(file, { readOnly: true });
        try { return db.prepare('SELECT mid FROM observation ORDER BY spoken_ms,mid').all().map(row => row.mid); }
        finally { db.close(); }
    }
    assert.deepEqual(rows(), [mid, mid, mids[3]]);
    await services.deleteMeeting(mid);
    assert.deepEqual(rows(), [mids[3]]);
});
