import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analytics, archive, plugin, prepared, provision, task } from './application';
import { candidate, fact, ok, signal, sqliteTest, temp } from './fixture';
import { day, issue, range } from '../plugins/jira-analytics-fixtures';

sqliteTest('drawer requires the selected point and current project grant, returns only readable local history', async t => {
    const files = archive(temp(t), 8);
    const { project, other, mids, dirs, jira, file } = files;
    jira.rows.push(issue(2, 1, range.startMs + day));
    jira.rows.push(issue(3, 1, range.startMs + 12 * day));
    const early = range.startMs - day;
    const session = join(dirs[0], 'session.json');
    const saved = JSON.parse(readFileSync(session, 'utf8'));
    saved.createdAt = new Date(early).toISOString();
    saved.files[0].startedAtMs = early;
    writeFileSync(session, JSON.stringify(saved));
    const app = files.start();
    const { plugins, services, api } = app;
    t.after(() => services.close());
    const access = await provision(app, project);
    const route = (path: string, params = {}, id = project) =>
        plugins.routeProject(analytics, path, id, 'GET', async () => params) as Promise<any>;
    const { criteriaRevision, snapshotRevision } = await route('state');
    const pointsInput = { snapshotRevision, criteriaRevision,
        start: new Date(range.startMs + 2 * day).toISOString(), end: new Date(range.endMs).toISOString() };
    const points = await route('points', pointsInput);
    assert.equal(points.issuesWithInsights, undefined);
    const selection = { issueId: task, snapshotRevision, criteriaRevision: points.criteriaRevision };
    const detail = () => route('issue', { ...selection, view: 'detail' });
    const { insightsRevision } = await detail();
    assert.ok(insightsRevision);
    const params = { ...selection, insightsRevision };
    const read = (patch = {}) => route('meeting-insights', { ...params, ...patch });
    assert.deepEqual(await read(), { items: [] });
    await assert.rejects(read({ issueId: '3' }), { status: 409 }); // Another point on this chart.
    await assert.rejects(read({ issueId: '2' }), { status: 409 });
    await assert.rejects(route('issue', { ...selection, issueId: '2', view: 'detail' }), { status: 409 });
    await assert.rejects(read({ criteriaRevision }), { status: 409 });
    await assert.rejects(read({ insightsRevision: 'modified' }), { status: 409 });
    await assert.rejects(route('meeting-insights', params, other), { status: 409 });
    const calls = jira.calls.length;
    for (const [i, mid] of mids.entries()) {
        const cmd = await prepared(api, access, mid);
        if (i === 2) cmd.packet.mentions[0].resolution = candidate;
        if (i === 3) cmd.packet.mentions[0].resolution = { ...candidate, link: 'ambiguous' };
        if (i === 4) cmd.packet.mentions[0].resolution = { ...candidate, link: 'rejected', method: 'manual' };
        cmd.packet.observations[0].body = 'Original ' + i;
        await ok(api.saveMeetingResult(cmd));
    }
    const key = { access, mid: mids[0], signal };
    const packet = await ok(api.getMeetingResult(key));
    await ok(api.saveManualCorrection({ ...key, anchor: packet.effective!.observations[0].anchor,
        expectedRev: packet.rev, expectedEdit: packet.editRev, cid: 'fix', baseRun: packet.saved!.run,
        patch: { target: 'fact', value: { ...fact, body: 'Уточнили формат файла.', kind: 'clarification' } } }));
    const repeat = await prepared(api, access, mids[1]);
    Object.assign(repeat.packet.observations[0], { body: 'The export might time out.', kind: 'risk', certainty: 'possible' });
    const previous = await ok(api.getProcessingState({ ...key, mid: mids[1] }));
    await ok(api.saveMeetingResult({ ...repeat, expectedRev: previous.rev, expectedPreviousRun: previous.saved!.run }));
    app.controller.setProject(mids[5], other);
    await services.deleteMeeting(mids[6]);
    writeFileSync(join(dirs[7], 'transcription.json'), '{}');
    const before = readFileSync(file);
    assert.deepEqual(await read(), { items: [
        { createdMs: files.createdMs(1), kind: 'risk', body: 'The export might time out.' },
        { createdMs: early, kind: 'clarification', body: 'Уточнили формат файла.' },
    ] });
    assert.deepEqual((await route('points', pointsInput)).issuesWithInsights, [task]);
    assert.deepEqual(before, readFileSync(file));
    app.controller.setProject(mids[0], other);
    writeFileSync(join(dirs[1], 'transcription.json'), '{}');
    assert.equal((await route('points', pointsInput)).issuesWithInsights, undefined);
    assert.equal(jira.calls.length, calls);
    assert.deepEqual(services.llmUsage.snapshot().models, []);
    await plugins.setEnabled(plugin, false);
    assert.equal((await detail()).insightsRevision, undefined);
    assert.deepEqual(await read(), { items: [] });
    await plugins.setEnabled(plugin, true);
    files.connection.save({ ...jira.connection, apiToken: 'rotated' });
    await assert.rejects(read(), { status: 409 });
    await plugins.setEnabled(analytics, false);
    await assert.rejects(read(), { status: 409 });
});

sqliteTest('drawer skips stale sources across page boundaries without disclosing a hidden tail', async t => {
    const files = archive(temp(t), 19);
    const { project, mids, dirs } = files;
    const app = files.start();
    const { plugins, api } = app;
    t.after(() => app.services.close());
    const access = await provision(app, project);
    const route = (path: string, params = {}) =>
        plugins.routeProject(analytics, path, project, 'GET', async () => params) as Promise<any>;
    const state = await route('state');
    const selection = { issueId: task, snapshotRevision: state.snapshotRevision, criteriaRevision: state.savedCriteriaRevision };
    const { insightsRevision } = await route('issue', { ...selection, view: 'detail' });
    for (const mid of mids) await ok(api.saveMeetingResult(await prepared(api, access, mid)));
    const read = (cursor?: string) => route('meeting-insights', { ...selection, insightsRevision, ...(cursor && { cursor }) });
    const before = await read();
    assert.ok(before.nextCursor);
    for (const i of [0, 1, 18]) {
        const path = join(dirs[i], 'transcription.json');
        const data = JSON.parse(readFileSync(path, 'utf8'));
        data.transcript.segments[0].text = 'New transcript';
        writeFileSync(path, JSON.stringify(data));
    }
    const current = await read();
    assert.deepEqual(current.items.map((item: { body: string }) => item.body),
        mids.slice(2, 18).reverse().map(mid => 'Observation ' + mid));
    assert.equal(current.nextCursor, undefined);
    await assert.rejects(read(before.nextCursor));
});
