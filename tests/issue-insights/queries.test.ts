import assert from 'node:assert/strict';
import { access, candidate, fixture, issue, key, ok, packet, save, sqliteTest, verified } from './fixture';

sqliteTest('two visits to the same status use speech time, exclude unknown timestamps and the right edge', async t => {
    const { store, host } = await fixture(t);
    for (const [mid, start] of [['one', 1000], ['between', 1100], ['two', 1300], ['end', 1400], ['unknown', null]] as const) {
        const p = packet();
        host.snapshot = { ...host.snapshot, audioStartMs: start };
        p.observations[0].evidence[0].audioStartMs = start;
        await save(store, p, mid);
    }
    const visit = async (fromMs: number, toMs: number) => (await ok(store.getIssueHistory({
        ...issue, clock: 'speech', period: { fromMs, toMs },
    }))).items.map(x => x.mid);
    assert.deepEqual(await visit(1100, 1200), ['one']);
    assert.deepEqual(await visit(1400, 1500), ['two']);
    assert.deepEqual(await visit(1200, 1400), ['between']);
    assert.equal((await ok(store.getIssueHistory(issue))).items.find(x => x.mid === 'unknown')!.spokenMs, null);
});

sqliteTest('stable tied pages, repeated mentions, distinct discussion, restricted reverse lookup and invalidated cursor', async t => {
    const { store: s, host } = await fixture(t);
    const p = packet(), m = p.mentions[0], o = p.observations[0];
    const data = {
        mentions: [m, {
            ...m, ref: 'b', spelling: 'PIM-2', role: 'mention' as const, resolution: verified('2'),
            locator: { channel: 'transcript' as const, segment: 0, firstChar: 23, endChar: 28 }
        },
            { ...m, ref: 'z', locator: { channel: 'transcript' as const, segment: 0, firstChar: 36, endChar: 44 } },
            { ...m, ref: 'hint', locator: { channel: 'transcript' as const, segment: null, firstChar: 0, endChar: 8 }, resolution: candidate }],
        observations: [o, { ...o, oid: 'a', body: 'Second blocker' }, { ...o, ref: 'z', oid: 'b', kind: 'risk' as const },
            { ...o, ref: 'hint', oid: 'h' }]
    };
    for (const mid of ['z', 'm']) await save(s, data, mid);
    const rows = [];
    let cursor: string | undefined;
    do {
        const page = await ok(s.getIssueHistory({ ...issue, limit: 2, ...(cursor && { cursor }) }));
        rows.push(...page.items.map(r => r.mid + r.oid));
        cursor = page.next ?? undefined;
    } while (cursor && rows.length < 10);
    assert.deepEqual(rows, ['ma', 'mo', 'mb', 'za', 'zo', 'zb']);
    const page = await ok(s.getIssueMeetings({ ...issue, limit: 1 }));
    assert.equal(page.items[0].occurrences, 2);
    assert.equal((await ok(s.getIssueMeetings({ ...issue, cursor: page.next!, limit: 1 }))).items[0].mid, 'z');
    assert.deepEqual((await ok(s.getIssueMeetings({ ...issue, issueId: '2', discussionOnly: true }))).items, []);
    assert.deepEqual((await ok(s.getIssuesByMeeting(key))).items.map(r => r.issueId), ['2', issue.issueId]);
    host.ids = [issue.issueId];
    host.generation++;
    assert.deepEqual((await ok(s.getIssuesByMeeting(key))).items.map(r => r.issueId), [issue.issueId]);
    assert.deepEqual(await s.getMeetingResult(key), { ok: false, code: 'denied' });
    assert.deepEqual(await s.getIssueMeetings({ ...issue, cursor: page.next!, limit: 1 }), { ok: false, code: 'cursor' });
    const first = await ok(s.getIssueHistory({ ...issue, limit: 1 }));
    await save(s, packet(), 'new');
    assert.deepEqual(await s.getIssueHistory({ ...issue, cursor: first.next!, limit: 1 }), { ok: false, code: 'cursor' });
    assert.deepEqual(await s.getIssueHistory({ ...issue, kinds: [] }), { ok: false, code: 'invalid' });
    assert.deepEqual(await s.getIssueHistory({ ...issue, access: { ...access, activation: 'old' } }), { ok: false, code: 'denied' });
});

sqliteTest('large multi-byte pages stop before the first overflowing row and keep that row for the next page', async t => {
    const { store } = await fixture(t);
    const data = packet();
    const observations = Array.from({ length: 80 }, (_, i) => ({ ...data.observations[0], oid: 'o' + i, body: '界'.repeat(4000) + i }));
    await save(store, { ...data, observations });
    const found = new Set<string>();
    let cursor: string | undefined;
    do {
        const page = await ok(store.getIssueHistory({ ...issue, limit: 100, ...(cursor && { cursor }) }));
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 256 * 1024);
        for (const row of page.items) {
            assert(!found.has(row.oid));
            found.add(row.oid);
        }
        cursor = page.next ?? undefined;
    } while (cursor);
    assert.equal(found.size, 80);
});

sqliteTest('normal plans start at the verified issue range and restrict observations by mention', async t => {
    const { store, file } = await fixture(t);
    await save(store);
    await store.close();
    const { pageQuery } = require('../../src/infrastructure/storage/issue-insights/queries');
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try {
        const { sql, args } = pageQuery({ op: 'getIssueHistory', p: { ...issue, kinds: ['blocker'], period: { fromMs: 0, toMs: 11 } } }, 1);
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r: { detail: string }) => r.detail).join('\n');
        assert.match(plan, /SEARCH m USING INDEX by_issue .*created_ms/);
        assert.match(plan, /SEARCH o USING INDEX by_mention/);
        assert.doesNotMatch(plan, /SCAN [mohra]\b/);
    } finally { db.close(); }
});

sqliteTest('versioned display and summary mentions never become evidence of discussion', async t => {
    const { store, host } = await fixture(t);
    const { hash } = require('./fixture');
    const sourceVersion = hash('display');
    host.snapshot = { ...host.snapshot, summary: { text: 'PIM-1234', sourceVersion }, frames: [{ frameRef: 'frame', sourceVersion, issueKey: 'PIM-1234' }] };
    const m = packet().mentions[0];
    await save(store, {
        mentions: [
            { ...m, role: 'display', locator: { channel: 'screen', sourceVersion, frameRef: 'frame' } },
            { ...m, ref: 'summary', role: 'mention', locator: { channel: 'summary', sourceVersion, firstChar: 0, endChar: 8 } },
        ], observations: []
    });
    const pair = (await ok(store.getIssueMeetings(issue))).items[0];
    assert.deepEqual(pair.roles, ['display', 'mention']);
    assert.equal(pair.occurrences, 2);
    assert.deepEqual((await ok(store.getIssueMeetings({ ...issue, discussionOnly: true }))).items, []);
    assert.deepEqual((await ok(store.getIssueHistory(issue))).items, []);
});

sqliteTest('a corrupted effective body cannot appear in a history response', async t => {
    const { store, file, reopen } = await fixture(t);
    await save(store);
    await store.close();
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try { db.exec("UPDATE observation SET body='tampered'"); } finally { db.close(); }
    const s = await reopen();
    assert.deepEqual(await s.getIssueHistory(issue), { ok: false, code: 'corrupt' });
});

sqliteTest('meeting view pages newest meetings first, preserving speech order and hiding shared restricted evidence', async t => {
    const { store, host } = await fixture(t);
    const p = packet();
    Object.assign(host, { authorize: () => ({ generation: '1', issueIds: host.ids,
        issueKeys: new Map([[issue.issueId, 'PIM-1234']]) }) });
    host.snapshot = { ...host.snapshot, segments: [...host.snapshot.segments, { text: 'Later', startMs: 300, endMs: 500 }] };
    const later = { ...p.observations[0], oid: 'a', body: 'Second', evidence: [{
        ...p.observations[0].evidence[0], segment: 1, firstChar: 0, endChar: 5, quote: 'Later', startMs: 300, endMs: 500,
    }] };
    await save(store, { ...p, observations: [later, ...p.observations] }, 'new', 30);
    await save(store, p, 'old', 10);
    await save(store, { ...p, observations: [...p.observations, { ...p.observations[0], oid: 'secret', body: 'PRIVATE-42' }] }, 'hidden', 20);
    const rows = [];
    let cursor: string | null = null;
    do {
        const page = await ok(store.getIssueHistory({ ...issue, meetingView: true, limit: 1, ...(cursor && { cursor }) }));
        rows.push(...page.items.map(r => [r.mid, r.body]));
        cursor = page.next;
    } while (cursor);
    assert.deepEqual(rows, [['new', 'Waiting for access'], ['new', 'Second'], ['old', 'Waiting for access']]);
    const matches = [];
    cursor = null;
    do {
        const page = await ok(store.getIssueInsightMatches({ access: issue.access, signal: issue.signal,
            issueIds: [issue.issueId], limit: 1, ...(cursor && { cursor }) }));
        matches.push(...page.items.map(({ mid, issueId }) => [mid, issueId]));
        cursor = page.next;
    } while (cursor);
    assert.deepEqual(matches, [['old', issue.issueId], ['new', issue.issueId]]);
});
