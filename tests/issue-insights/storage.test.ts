import assert from 'node:assert/strict';
import { access, begin, candidate, fact, fixture, hash, input, issue, key, ok, packet, save, signal, sqliteTest, start, verified } from './fixture';
import type { Edit, InsightsStore, Patch } from '../../src/infrastructure/storage/issue-insights/contracts';

sqliteTest('single running attempt, CAS, replay, reuse, cancellation and empty replacement', async t => {
    const { store: s } = await fixture(t);
    const cmd = begin();
    const [a, b] = await Promise.all([ok(s.beginAttempt(cmd)), s.beginAttempt(begin())]);
    assert.equal(a.action, 'started');
    assert.deepEqual(b, { ok: false, code: 'conflict' });
    assert.equal((await ok(s.beginAttempt(cmd))).action, 'existing');
    const stop = { scope: access.scope, mid: 'm', run: cmd.run, status: 'cancelled' as const, error: null };
    assert.deepEqual(await ok(s.finishUnsuccessful(stop)), await ok(s.finishUnsuccessful(stop)));
    const pub = await start(s, begin('m', 2));
    const saved = await ok(s.saveMeetingResult(pub));
    assert.deepEqual(await s.saveMeetingResult({ ...pub, packet: packet({ body: 'Different' }) }), { ok: false, code: 'conflict' });
    assert.equal((await ok(s.beginAttempt({ ...begin('m', 4), force: false }))).action, 'reuse');
    const empty = await start(s, begin('m', 4), { mentions: [], observations: [] });
    assert.equal((await ok(s.saveMeetingResult({ ...empty, expectedPreviousRun: saved.saved.run }))).action, 'replaced');
    assert.deepEqual((await ok(s.getMeetingResult(key))).original?.observations, []);
    assert.deepEqual((await ok(s.getIssueHistory(issue))).items, []);
    assert.equal((await ok(s.getProcessingState(key))).latest?.seq, 3);
    assert.deepEqual(await s.saveMeetingResult(pub), { ok: false, code: 'conflict' });
});

sqliteTest('invalid evidence, wrong source, and failed reprocessing cannot overwrite last success', async t => {
    const { store: s, host } = await fixture(t);
    const first = await save(s);
    for (const change of [{ quote: 'fabricated' }, { audioId: 'other' }, { startMs: 99 }, { segment: 22 },
    { firstChar: 51, endChar: 52, quote: '\ud83d' }, { extra: 'unexpected' }]) {
        const cmd = await start(s, begin('m', (await ok(s.getProcessingState(key))).rev));
        Object.assign(cmd.packet.observations[0].evidence[0], change);
        assert.deepEqual(await s.saveMeetingResult({ ...cmd, expectedPreviousRun: first.saved.run }), { ok: false, code: 'invalid' });
        const st = await ok(s.getProcessingState(key));
        assert.equal(st.latest?.status, 'failed');
        assert.deepEqual(st.saved, first.saved);
    }
    host.current = { ...input, transcriptVer: hash('new') };
    assert.deepEqual(await ok(s.checkFreshness({ ...key, current: host.current })), { state: 'stale', reasons: ['transcript'] });
    assert.equal((await ok(s.getIssueHistory(issue))).items.length, 0);
    assert.equal((await ok(s.getIssueHistory({ ...issue, includeStale: true }))).items[0].body, fact.body);
    host.current = 'unverified';
    assert.deepEqual((await ok(s.getIssueHistory({ ...issue, includeStale: true }))).items[0].fresh,
        { state: 'unavailable', reason: 'unverified' });
    host.current = null;
    assert.equal((await ok(s.getIssueHistory({ ...issue, includeStale: true }))).items.length, 0);
});

async function edit(s: InsightsStore, patch: Patch): Promise<Edit> {
    const d = await ok(s.getMeetingResult(key));
    const target = patch.target === 'link' ? d.effective!.mentions[0] : d.effective!.observations[0];
    return { ...key, patch, anchor: target.anchor, cid: 'edit-' + d.editRev, baseRun: d.saved!.run, expectedEdit: d.editRev, expectedRev: d.rev };
}

sqliteTest('confirmation, text, rejection and pending decisions survive replacements independently of local ids', async t => {
    const { store: s, reopen } = await fixture(t);
    const initial = await save(s, packet({}, candidate));
    assert.deepEqual((await ok(s.getIssueHistory(issue))).items, []);
    const confirm = await edit(s, { target: 'link', value: verified(undefined, 'manual') });
    const applied = await ok(s.saveManualCorrection(confirm));
    assert.deepEqual(await ok(s.saveManualCorrection(confirm)), applied);
    assert.equal((await ok(s.getIssueHistory(issue))).items.length, 1);
    const patch = await edit(s, { target: 'fact', value: { ...fact, body: 'Corrected', episodeId: 'group' } });
    await ok(s.saveManualCorrection(patch));
    const data = packet({}, candidate);
    data.observations[0].oid = 'new';
    const cmd = await start(s, begin('m', 4, 2), data);
    await ok(s.saveMeetingResult({ ...cmd, expectedPreviousRun: initial.saved.run }));
    const r = await reopen();
    const row = (await ok(r.getIssueHistory(issue))).items[0];
    assert.deepEqual([row.oid, row.body, row.episodeId, row.corrected], ['new', 'Corrected', 'group', true]);
    assert.equal((await ok(r.getMeetingResult(key))).original!.observations[0].body, fact.body);
    await ok(r.saveManualCorrection(await edit(r, { target: 'link', value: { ...candidate, link: 'rejected', method: 'manual' } })));
    const replacement = await start(r, begin('m', 7, 3), packet({ body: 'New meaning' }, candidate));
    await ok(r.saveMeetingResult({ ...replacement, expectedPreviousRun: cmd.run }));
    const result = await ok(r.getMeetingResult(key));
    assert.equal(result.pendingCorrections, 1);
    assert.equal(result.effective!.mentions[0].resolution.link, 'rejected');
    assert.equal(result.effective!.observations[0].body, 'New meaning');
    assert.deepEqual((await ok(r.getIssueHistory(issue))).items, []);
});

sqliteTest('changing issue requires explicit review and invalidates concurrent publication', async t => {
    const { store: s } = await fixture(t);
    const initial = await save(s);
    const cmd = await start(s, begin('m', 2));
    await ok(s.saveManualCorrection(await edit(s, { target: 'link', value: verified('2', 'manual') })));
    assert.deepEqual(await s.saveMeetingResult({ ...cmd, expectedPreviousRun: initial.saved.run }), { ok: false, code: 'conflict' });
    assert.equal((await ok(s.getMeetingResult(key))).effective!.observations[0].review, true);
    for (const id of [issue.issueId, '2']) assert.deepEqual((await ok(s.getIssueHistory({ ...issue, issueId: id }))).items, []);
    await ok(s.saveManualCorrection(await edit(s, { target: 'fact', value: fact })));
    assert.equal((await ok(s.getIssueHistory({ ...issue, issueId: '2' }))).items.length, 1);
});

sqliteTest('site, connection, revision and project partition identical ids, purge removes all partitions only for mid', async t => {
    const { store: s, host } = await fixture(t);
    for (const [i, part] of [{}, { site: 'https://b.invalid' }, { localProject: 'other' },
    { connectionId: hash('other') }, { scopeRev: '2' }].entries()) {
        const a = { ...access, scope: { ...access.scope, ...part } };
        host.permissions.push(a);
        await save(s, packet({ body: String(i) }), 'm', 10, a);
        assert.deepEqual((await ok(s.getIssueHistory({ ...issue, access: a }))).items.map(x => x.body), [String(i)]);
    }
    await ok(s.saveManualCorrection(await edit(s, { target: 'fact', value: fact })));
    await save(s, packet(), 'keep');
    for (const n of [5, 0]) assert.equal((await ok(s.deleteMeetingData({ mid: 'm', signal }))).deletedPartitions, n);
    assert.deepEqual((await ok(s.getIssueHistory(issue))).items.map(x => x.mid), ['keep']);
    assert.equal((await ok(s.getProcessingState(key))).latest, null);
    assert.deepEqual((await ok(s.getMeetingResult(key))).corrections, []);
});

sqliteTest('a second manual binding of a candidate cannot move a fact without review', async t => {
    const { store: s } = await fixture(t);
    await save(s, packet({}, candidate));
    await ok(s.saveManualCorrection(await edit(s, { target: 'link', value: verified(undefined, 'manual') })));
    await ok(s.saveManualCorrection(await edit(s, { target: 'link', value: verified('2', 'manual') })));
    assert.equal((await ok(s.getMeetingResult(key))).effective!.observations[0].review, true);
    assert.deepEqual((await ok(s.getIssueHistory({ ...issue, issueId: '2' }))).items, []);
});

sqliteTest('changed transcript leaves a rejection pending and excludes even archived discussion', async t => {
    const { store: s, host, reopen } = await fixture(t);
    const first = await save(s);
    await ok(s.saveManualCorrection(await edit(s, { target: 'link', value: { ...candidate, link: 'rejected', method: 'manual' } })));
    host.current = { ...input, transcriptVer: hash('changed') };
    const cmd = await start(s, { ...begin('m', 3, 1), input: host.current });
    await ok(s.saveMeetingResult({ ...cmd, expectedPreviousRun: first.saved.run }));
    const r = await reopen();
    const d = await ok(r.getMeetingResult(key));
    assert.equal(d.corrections[0].disposition, 'pending');
    assert.deepEqual((await ok(r.getIssueHistory({ ...issue, includeStale: true }))).items, []);
});

sqliteTest('stale previous run, malformed DTO, unsupported fields and invalid period never change the saved result', async t => {
    const { store: s } = await fixture(t);
    const { saved } = await save(s);
    const wrong = await start(s, begin('m', 2));
    assert.deepEqual(await s.saveMeetingResult(wrong), { ok: false, code: 'conflict' });
    const bad = await start(s, begin('m', 4));
    assert.deepEqual(await s.saveMeetingResult({
        ...bad, expectedPreviousRun: saved.run,
        packet: { ...bad.packet, observations: [{ ...bad.packet.observations[0], body: ' ' }] }
    }), { ok: false, code: 'invalid' });
    assert.deepEqual(await s.getProcessingState({ ...key, sql: 'SELECT 1' } as typeof key), { ok: false, code: 'invalid' });
    assert.deepEqual(await s.getIssueHistory({ ...issue, period: { fromMs: 7, toMs: 7 } }), { ok: false, code: 'invalid' });
    assert.deepEqual((await ok(s.getProcessingState(key))).saved, saved);
});

sqliteTest('caller-owned snapshots cannot change the active operation and a changed source blocks commit', async t => {
    const { store: s, host } = await fixture(t);
    const cmd = await start(s);
    const write = s.saveMeetingResult(cmd);
    cmd.packet.observations[0].body = 'unexpected mutation';
    await ok(write);
    assert.equal((await ok(s.getIssueHistory(issue))).items[0].body, fact.body);
    const next = await start(s, begin('m', 2));
    const replacement = s.saveMeetingResult({ ...next, expectedPreviousRun: cmd.run });
    host.current = { ...input, sourcesHash: hash('new anchor') };
    assert.deepEqual(await replacement, { ok: false, code: 'stale' });
    const state = await ok(s.getProcessingState(key));
    assert.equal(state.saved?.run, cmd.run);
    assert.deepEqual(state.fresh, { state: 'stale', reasons: ['sources'] });
});

sqliteTest('legacy Nova-3 and explicit Deepgram share the same saved input version', async t => {
    const { transcriptFingerprint } = require('../../src/core/summary/source');
    const legacy = {
        text: 'PIM-1234', audioFileId: 'audio', audioFile: 'a', language: 'en', diarize: false, model: 'nova-3',
        createdAt: '2026-01-01T00:00:00.000Z', segments: []
    };
    const { store: s, host } = await fixture(t);
    host.current = { ...input, transcriptVer: transcriptFingerprint(legacy) };
    const cmd = await start(s, { ...begin(), input: host.current }, { mentions: [], observations: [] });
    await ok(s.saveMeetingResult(cmd));
    host.current = { ...input, transcriptVer: transcriptFingerprint({ ...legacy, provider: 'deepgram' }) };
    assert.equal((await ok(s.getProcessingState(key))).fresh.state, 'current');
    assert.equal((await ok(s.beginAttempt({ ...begin('m', 2), input: host.current, force: false }))).action, 'reuse');
});
