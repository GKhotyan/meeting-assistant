import assert from 'node:assert/strict';
import { begin, fixture, input, issue, ok, packet, sqliteTest, start } from './fixture';
import type { Kind } from '../../src/infrastructure/storage/issue-insights/contracts';

sqliteTest('PIM-1234 keeps five chronological reports and source references across restart and replay', async t => {
    const { store, reopen, host } = await fixture(t);
    const events: [string, Kind, string][] = [
        ['Grooming', 'decision', 'Use a sandbox'],
        ['Daily1', 'blocker', 'Waiting for access'],
        ['Daily2', 'blocker', 'Waiting for access'],
        ['Daily3', 'resolution', 'Access granted'],
        ['Planning', 'risk', 'Sandbox may expire'],
    ];
    for (const i of [3, 1, 0, 4, 2]) {
        const [mid, kind, body] = events[i];
        const data = packet({ kind, body, state: kind === 'resolution' ? 'resolved' : null });
        const cmd = await start(store, { ...begin(mid), createdMs: 10 + i }, {
            ...data, observations: [...data.observations, { ...data.observations[0], oid: 'repeat' }],
        });
        assert.equal((await ok(store.saveMeetingResult(cmd))).action, 'inserted');
        assert.equal((await ok(store.saveMeetingResult(cmd))).action, 'existing');
    }
    host.source = () => { throw Error('Read attempted to load transcript'); };
    const history = await ok(store.getIssueHistory(issue));
    assert.deepEqual(history.items.map(r => [r.mid, r.kind, r.body]), events);
    for (const r of history.items) {
        assert.equal(r.transcriptVer, input.transcriptVer);
        assert.equal(r.spelling, 'PIM-1234');
        assert.deepEqual(r.evidence, packet().observations[0].evidence);
        assert.equal(r.spokenMs, 1100);
    }
    assert.deepEqual((await ok(store.getIssueHistory({
        ...issue, kinds: ['blocker', 'resolution'],
        period: { fromMs: 12, toMs: 14 }
    }))).items.map(r => r.mid), ['Daily2', 'Daily3']);
    assert.deepEqual(await ok((await reopen()).getIssueHistory(issue)), history);
});
