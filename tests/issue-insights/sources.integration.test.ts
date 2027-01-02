import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { scenarioStorageKey } from '../../src/plugins/ai-screen-analysis/scenario';
import { issuesKey } from '../../src/plugins/jira/meeting-issues';
import { archive, prepared, provision, task } from './application';
import { hash, ok, signal, sqliteTest, temp } from './fixture';

const ai = 'ai-screen-analysis';
const key = 'PIM-1234';

sqliteTest('only source-specific, current Jira snapshots enrich permitted issues, with optional saved AI frames', async t => {
    const root = temp(t);
    const store = new ScopedStore(root);
    const { start, project, mids: [mid], jira } = archive(root);
    const app = start();
    t.after(() => app.services.close());
    const { api, plugins } = app;
    const access = await provision(app, project);
    const calls = jira.calls.length;
    const prepare = () => ok(api.prepare({ access, mid, signal }));
    const baseline = await prepare();
    const report = ['plugins', ai, scenarioStorageKey('jira-issue-keys', mid) + '.json'];
    const detections = [{ issueKey: key, frames: [{ number: 1, fileId: 'image', capturedAtMs: 1234 }] }];
    store.write(report, { status: 'failed', result: { provider: 'example', model: 'vision', screenshots: 1, detections } });
    function snapshot(source: string, keys: string[], title: string) {
        const { baseUrl, email } = jira.connection;
        store.write(['plugins', 'jira', issuesKey(mid, source) + '.json'], {
            scope: hash(JSON.stringify([baseUrl, email, keys])), unavailable: [],
            issues: keys.map(key => ({ key, summary: title, status: null, description: 'Details', url: baseUrl + '/browse/' + key })),
        });
    }
    snapshot('unknown', [key], 'Unknown');
    snapshot(ai, [key], 'Screen');
    snapshot('transcript', [key], 'Old');
    await plugins.setEnabled('jira', true);
    assert.deepEqual(await prepare(), baseline);
    snapshot('transcript', [key, 'PIM-2'], 'Speech');
    const speech = await prepare();
    assert.deepEqual(speech.source.jira?.map(x => [x.source, x.key, x.summary]), [['transcript', key, 'Speech']]);
    assert.notEqual(speech.input.sourcesHash, baseline.input.sourcesHash);
    assert.equal(speech.source.frames, undefined);
    await plugins.setEnabled(ai, true);
    const both = await prepare();
    assert.deepEqual(both.source.jira?.map(x => x.summary), ['Speech', 'Screen']);
    assert.equal(both.source.frames?.[0].issueKey, key);
    assert.notEqual(both.input.sourcesHash, speech.input.sourcesHash);
    const preview = await ok(api.extractContext({ access, mid, signal }));
    const item = preview.issues.find(i => i.key === key)!;
    assert.deepEqual(item.jira.map(j => j.source), ['transcript', ai]);
    assert.deepEqual(item.candidateIds, [task]);
    assert.deepEqual(preview.issues.find(i => i.key === 'PIM-2')?.jira, []);
    assert.equal(item.speechRefs.length, 2);
    assert.equal(item.displayRefs.length, 1);
    const command = await prepared(api, access, mid);
    const { sourceVersion, frameRef } = both.source.frames![0];
    const display = { ...command.packet.mentions[0], role: 'display' as const,
        locator: { channel: 'screen' as const, sourceVersion, frameRef } };
    command.packet = { mentions: [display], observations: [] };
    await ok(api.saveMeetingResult(command));
    const query = { access, signal, issueId: task };
    assert.deepEqual((await ok(api.getIssueMeetings(query))).items[0].roles, ['display']);
    assert.deepEqual((await ok(api.getIssueHistory(query))).items, []);
    const session = join(root, 'recordings', mid, 'session.json');
    writeFileSync(session, JSON.stringify({ ...JSON.parse(readFileSync(session, 'utf8')), files: [] }));
    assert.equal((await ok(api.getIssueMeetings(query))).items.length, 1);
    const archived = await ok(api.extractContext({ access, mid, signal }));
    assert.equal(archived.displays[0].timing, 'unknown');
    assert.equal(archived.relations.length, 0);
    snapshot(ai, [key], 'Changed');
    const changed = await ok(api.extractContext({ access, mid, signal }));
    assert.notEqual(changed.versions.fingerprint, archived.versions.fingerprint);
    assert.equal((await ok(api.getIssueMeetings(query))).items.length, 0);
    await plugins.setEnabled(ai, false);
    assert.deepEqual((await prepare()).source.jira, speech.source.jira);
    assert.equal((await prepare()).source.frames, undefined);
    assert.equal(jira.calls.length, calls);
    await plugins.setEnabled(ai, true);
    snapshot(ai, [key], 'Screen');
    await app.services.close();
    const restarted = start();
    t.after(() => restarted.services.close());
    await restarted.services.ready;
    const renewed = await ok(restarted.api.access(project, signal));
    assert.equal((await ok(restarted.api.getIssueMeetings({ ...query, access: renewed }))).items.length, 1);
    assert.equal(jira.calls.length, calls);
});

sqliteTest('saved partial AI frames bind display to the detected key and report version', async t => {
    const root = temp(t);
    const { start, project, mids: [mid] } = archive(root);
    const app = start();
    t.after(() => app.services.close());
    const { api, plugins } = app;
    const access = await provision(app, project);
    await plugins.setEnabled(ai, true);
    const store = new ScopedStore(root);
    const name = scenarioStorageKey('jira-issue-keys', mid);
    store.write(['plugins', ai, name + '.json'], { status: 'interrupted', checkpoint: { id: 'run', modelFingerprint: hash('model') } });
    const partial = (checkpointId: string) => store.write(['plugins', ai, name + '-partial.json'], { checkpointId, report: {
        processed: 1, total: 3, timeline: { intervals: [] }, detections: [{ issueKey: key, frames: [{ number: 1 }] }],
    } });
    partial('run');
    const request = { access, mid, signal };
    const { source } = await ok(api.prepare(request));
    assert.equal(source.screen?.processed, 1);
    const { sourceVersion, frameRef } = source.frames![0];
    const command = await prepared(api, access, mid);
    const display = { ...command.packet.mentions[0], role: 'display' as const,
        locator: { channel: 'screen' as const, sourceVersion, frameRef } };
    command.packet = { mentions: [{ ...display, spelling: 'PIM-2' }], observations: [] };
    assert.equal((await api.saveMeetingResult(command)).ok, false);
    const next = await prepared(api, access, mid);
    next.expectedRev = (await ok(api.getProcessingState(request))).rev;
    next.packet = { mentions: [display], observations: [] };
    partial('different');
    assert.equal((await api.saveMeetingResult(next)).ok, false);
    assert.equal((await ok(api.prepare(request))).source.frames, undefined);
});

sqliteTest('a saved AI interval supplies timing only for its own detected key and matching capture', async t => {
    const root = temp(t);
    const { start, project, mids: [mid], dirs } = archive(root);
    const session = join(dirs[0], 'session.json');
    writeFileSync(session, JSON.stringify({ ...JSON.parse(readFileSync(session, 'utf8')), files: [] }));
    const app = start();
    t.after(() => app.services.close());
    const access = await provision(app, project);
    await app.plugins.setEnabled(ai, true);
    const store = new ScopedStore(root);
    const read = async (issueKey: string, lastSeenUnixMs: number) => {
        store.write(['plugins', ai, scenarioStorageKey('jira-issue-keys', mid) + '.json'], { status: 'completed', result: {
            provider: 'fixture', model: 'vision', screenshots: 2,
            detections: [{ issueKey: key, frames: [{ number: 1, capturedAtMs: 10000 }] }],
            timeline: { intervals: [{ issueKey, firstSeenUnixMs: lastSeenUnixMs, lastSeenUnixMs,
                endCaptureUnixMs: 25000, endEstimated: true, audioStartOffsetMs: 0, audioLastSeenOffsetMs: 0 }] },
        } });
        return ok(app.api.extractContext({ mid, access, signal }));
    };
    const aligned = await read(key, 10000);
    assert.equal(aligned.displays[0].timing, 'offset');
    assert.equal(aligned.displays[0].endMs, 15000);
    assert.deepEqual(aligned.relations.map(r => r.kind), ['agreement', 'conflict', 'agreement']);
    assert.deepEqual((await read('PIM-2', 10000)).relations, []);
    assert.deepEqual((await read(key, 10001)).relations, []);
});
