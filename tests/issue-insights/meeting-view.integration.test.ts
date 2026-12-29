import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analytics, archive, plugin, prepared, provision, task } from './application';
import { candidate, ok, signal, sqliteTest, temp } from './fixture';
import { issueRows, saveReview } from './meeting-view-fixture';

type View = {
    viewVersion: string | null; limited: boolean;
    groups: { issue: { key: string; title: string; url: string } | null; observations: {
        kind: string; body: string; certainty: string; atMs: number | null;
        evidence: { quote: string; atMs: number | null }[];
    }[] }[];
};
type Status = { fresh: string; latest?: string; options: unknown[]; viewVersion: string | null };

sqliteTest('meeting view reads authorized saved content without LLM, without writes, and across restart', async t => {
    const root = temp(t), files = archive(root, 2);
    let app = files.start();
    t.after(() => app.services.close());
    const access = await provision(app, files.project);
    const [mid, second] = files.mids;
    const cmd = await prepared(app.api, access, mid);
    cmd.packet.observations[0].body = 'Ждём доступа · <img src=x onerror=alert(1)>';
    await ok(app.api.saveMeetingResult(cmd));
    const unlinked = await prepared(app.api, access, second);
    unlinked.packet.mentions[0].resolution = candidate;
    unlinked.packet.observations[0].evidence.splice(0, 1);
    await ok(app.api.saveMeetingResult(unlinked));
    const calls = files.jira.calls.length;
    const view = (id = mid) => app.plugins.route(plugin, 'observations', id) as Promise<View>;
    const status = () => app.plugins.route(plugin, 'status', mid) as Promise<Status>;
    const data = await view();
    assert.deepEqual(data.groups, [{
        issue: { key: 'PIM-1234', title: 'Synthetic 1234', url: 'https://fixture.atlassian.net/browse/PIM-1234' },
        observations: [{
            kind: 'blocker', body: cmd.packet.observations[0].body, certainty: 'reported', atMs: 100,
            evidence: [{ quote: 'needs access', atMs: 100 }, { quote: 'PIM-1234', atMs: null }],
        }],
    }]);
    assert.match(data.viewVersion!, /^[0-9a-f]{64}$/);
    const initial = await status();
    assert.deepEqual(initial.options, []);
    assert.equal(initial.latest, 'succeeded');
    assert.equal(initial.fresh, 'current');
    assert.equal(initial.viewVersion, data.viewVersion);
    const row = (await view(second)).groups[0];
    assert.equal(row.issue, null);
    assert.equal(row.observations[0].atMs, null);
    const before = readFileSync(files.file);
    assert.deepEqual(await view(), data);
    assert.deepEqual(readFileSync(files.file), before);
    assert.equal((await ok(app.api.getProcessingState({ access, mid, signal }))).rev, 2);
    assert.equal(files.jira.calls.length, calls);
    assert.deepEqual(app.services.llmUsage.snapshot().models, []);

    await app.services.close();
    app = files.start();
    await app.services.ready;
    assert.deepEqual((await view()).groups, data.groups);
    const transcript = join(files.dirs[0], 'transcription.json');
    const original = readFileSync(transcript, 'utf8');
    const changed = JSON.parse(original);
    changed.transcript.segments[0].text = 'Changed speech';
    changed.transcript.text = 'Changed speech';
    writeFileSync(transcript, JSON.stringify(changed));
    assert.equal((await status()).fresh, 'stale');
    assert.deepEqual((await view()).groups, data.groups);
    writeFileSync(transcript, original);
    const media = await app.services.cleanup.preview({ days: 1, types: ['audio'], protectAudio: true }, files.createdMs(1000));
    assert.equal((await app.services.cleanup.execute(media.token, files.createdMs(1000))).deletedFiles, 2);
    assert.equal((await status()).fresh, 'current');
    assert.deepEqual((await view()).groups, data.groups);
    writeFileSync(transcript, '{}');
    await assert.rejects(view(), { status: 409 });
    await assert.rejects(status(), { status: 409 });
    writeFileSync(transcript, original);

    const dir = join(root, 'plugins', analytics);
    const file = join(dir, readdirSync(dir).find(x => x.startsWith('state-'))!);
    const previous = readFileSync(file, 'utf8');
    const version = (await view()).viewVersion;
    writeFileSync(file, JSON.stringify({ ...JSON.parse(previous), denied: [task], revision: 'revoked' }));
    const filtered = await view();
    assert.notEqual(filtered.viewVersion, version);
    assert.deepEqual({ ...filtered, viewVersion: null }, { viewVersion: null, groups: [], limited: true });
    writeFileSync(file, previous);
    app.controller.setProject(mid, files.other);
    await assert.rejects(view(), { status: 409 });
    app.controller.setProject(mid, files.project);
    assert.deepEqual((await view()).groups, data.groups);
    await app.plugins.setEnabled(plugin, false);
    await assert.rejects(view(), { status: 409 });
    assert.equal(files.jira.calls.length, calls);
    assert.deepEqual(app.services.llmUsage.snapshot().models, []);
});

sqliteTest('mixed rows are filtered by current issue permissions before the meeting DTO is returned', async t => {
    const root = temp(t), files = archive(root, 1);
    files.jira.rows.push(...issueRows());
    const app = files.start();
    t.after(() => app.services.close());
    const access = await provision(app, files.project);
    await saveReview(files, app.api, access, 0, 'mixed');
    const mid = files.mids[0];
    const get = () => app.plugins.route(plugin, 'observations', mid) as Promise<View>;
    const all = await get();
    assert.equal(all.limited, false);
    assert.deepEqual(all.groups.map(g => g.issue?.key ?? null), [...issueRows().map(r => r.key), null]);
    assert.deepEqual(all.groups[0].observations.map(o => o.atMs), [272000, 279000, 286000, 454000]);
    assert.equal(all.groups[0].observations[0].evidence.length, 2);
    assert.deepEqual(all.groups.at(-1)?.observations.map(o => o.atMs), [440000, null]);
    const dir = join(root, 'plugins', analytics);
    const file = join(dir, readdirSync(dir).find(x => x.startsWith('state-'))!);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), denied: ['4201'], revision: 'partial' }));
    const filtered = await get();
    assert.equal(filtered.limited, true);
    assert.equal(filtered.groups.length, 8);
    assert.notEqual(filtered.viewVersion, all.viewVersion);
    assert.doesNotMatch(JSON.stringify(filtered), /4201|Import validation|некорректных файлов|malformed rows/);
    const current = await ok(app.api.access(files.project, signal));
    assert.deepEqual(await app.api.getMeetingResult({ access: current, mid, signal }), { ok: false, code: 'denied' });
    assert.deepEqual(await app.api.getIssueHistory({ access: current, issueId: '4201', signal }), { ok: false, code: 'denied' });
});
