import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Detail, Observation, Saved } from '../../src/infrastructure/storage/issue-insights/contracts';
import { meetingObservations } from '../../src/infrastructure/storage/issue-insights/meeting-observations';
import { candidate, input, issueId, packet, verified } from './fixture';

test('meeting projection filters hidden links, embedded keys, shared quotes and inaccessible correction contexts', () => {
    const allowed = packet({ body: 'Visible text' });
    const outside = packet({ body: 'Restricted finding' }, verified('2'));
    const hiddenEvidence = { ...outside.observations[0].evidence[0], segment: 1, quote: 'Private quote' };
    const obs = allowed.observations[0];
    const separate = (segment: number): Observation['evidence'] => [{ ...hiddenEvidence, segment, quote: 'Source ' + segment }];
    const mentions = [
        allowed.mentions[0],
        { ...outside.mentions[0], ref: 'restricted' },
        { ...allowed.mentions[0], ref: 'ambiguous', resolution: { ...candidate, link: 'ambiguous' as const },
            locator: { channel: 'transcript' as const, segment: 2, firstChar: 0, endChar: 8,
                basis: { key: 'PIM-2', match: 'ambiguous' as const } } },
        { ...allowed.mentions[0], ref: 'corrected', resolution: candidate },
    ];
    const findings: Observation[] = [
        obs,
        { ...outside.observations[0], oid: 'hidden', ref: 'restricted', evidence: [hiddenEvidence] },
        { ...obs, oid: 'ambiguous', ref: 'ambiguous', body: 'No key in text', evidence: separate(2) },
        { ...obs, oid: 'shared', body: 'Same source', evidence: [hiddenEvidence] },
        { ...obs, oid: 'embedded', body: 'Depends on pim-2', evidence: separate(3) },
        { ...obs, oid: 'corrected', ref: 'corrected', body: 'Reassigned finding', evidence: separate(4) },
    ];
    const original: Saved = { ...input, mid: 'm', createdMs: 1000, run: '1', seq: 1, savedMs: 2000,
        inputHash: '', outputHash: '', format: 1, mentions, observations: findings };
    const effective: NonNullable<Detail['effective']> = {
        mentions: mentions.map(m => ({ ...m, anchor: m.ref })),
        observations: findings.map(o => ({ ...o, anchor: o.oid, review: false })),
    };
    const edits: Parameters<typeof meetingObservations>[1] = [{
        anchor: 'corrected', cid: '1', baseRun: '1', disposition: 'applied', editedMs: 2000, editRev: 1,
        transcriptVer: input.transcriptVer, issueContext: '2', reassigned: 1, patch: { target: 'link', value: { ...candidate, method: 'manual' } },
    }];
    const view = meetingObservations({ original, effective }, edits, [[issueId, 'PIM-4321']]);
    assert.deepEqual(view, { limited: true, groups: [{ issueId, observations: [{
        kind: 'blocker', body: 'Visible text', certainty: 'reported', atMs: 100,
        evidence: [{ quote: 'needs access', atMs: 100 }, { quote: 'PIM-1234', atMs: null }],
    }] }] });
    assert.deepEqual(meetingObservations({ original, effective }, [{ ...edits[0], disposition: 'pending' }],
        [[issueId, 'PIM-4321']]), { limited: true, groups: [] });
});

test('meeting projection uses saved time ahead of segment index and puts unsegmented observations in source order', () => {
    const data = packet({}, verified());
    const base = data.observations[0];
    const timed = (segment: number, startMs: number) => ({
        ...base.evidence[0], segment, startMs, endMs: startMs + 1,
    });
    const text = { ...base.evidence[1], quote: 'An untimed fragment' };
    const observations: Observation[] = [
        { ...base, oid: '0', body: 'Later', evidence: [timed(0, 900)] },
        { ...base, oid: '1', body: 'Untimed second', evidence: [{ ...text, firstChar: 25 }] },
        { ...base, oid: '2', body: 'Earlier', evidence: [timed(1, 200), timed(2, 100)] },
        { ...base, oid: '3', body: 'Untimed first', evidence: [{ ...text, firstChar: 10 }] },
    ];
    const original: Saved = { ...input, mid: 'm', createdMs: 1000, run: '1', seq: 1, savedMs: 2000,
        inputHash: '', outputHash: '', format: 1, mentions: data.mentions, observations };
    const effective = { mentions: data.mentions.map(m => ({ ...m, anchor: m.ref })),
        observations: observations.map(o => ({ ...o, anchor: o.oid, review: false })) };
    const result = meetingObservations({ original, effective }, [], [[issueId, 'PIM-1234']]);
    assert.deepEqual(result.groups[0].observations.map(o => [o.body, o.atMs]),
        [['Earlier', 100], ['Later', 900], ['Untimed first', null], ['Untimed second', null]]);
    assert.deepEqual(result.groups[0].observations[0].evidence.map(e => e.atMs), [100, 200]);
});
