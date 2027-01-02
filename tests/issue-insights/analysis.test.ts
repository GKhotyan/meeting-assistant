import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareRequest } from '../../src/plugins/issue-insights/request';
import { ObservationError, parseObservations } from '../../src/plugins/issue-insights/response';
import { observationPacket } from '../../src/server/issue-insights-packet';
import { cases, scenario } from './quality';

const limits = { contextTokens: 16384, outputTokens: 4096 };
for (const item of cases) test('mock contract and evidence for ' + item.name, () => {
    const c = scenario(item);
    const request = prepareRequest(c, limits);
    const packet = observationPacket(JSON.stringify({ observations: item.expected }), c, request, 10);
    assert.equal(packet.observations.length, item.expected.length);
    for (const [index, o] of packet.observations.entries()) {
        const expected = item.expected[index], m = packet.mentions.find(m => m.ref === o.ref)!;
        assert.equal(o.kind, expected.kind);
        assert.equal(o.certainty, expected.certainty);
        assert.equal(o.body, expected.text);
        assert.deepEqual(o.evidence.map(e => e.quote), expected.segments.map(i => item.speech[i]));
        assert.equal(m.resolution.issueId, item.similar ? null : item.name === 'Grooming 2' ? '8001' : '8000');
        assert.ok(m.locator.channel === 'transcript' && m.locator.basis?.match === expected.match);
    }
    if (item.screen) assert.equal(Object.values(request.screen)[0].length, 1);
    const input = JSON.parse(request.messages[1].content);
    assert.equal(input.speech.length, item.speech.length);
    assert.deepEqual(input.issues.map((row: any) => row.key).sort(), ['PIM-1234', 'PIM-1256']);
    assert.ok(!request.messages[1].content.includes('8000'));
});

test('reject fabricated references, merge duplicates and quarantine contradictory matches', () => {
    const example = cases[0].expected[0];
    const request = prepareRequest(scenario(cases[0]), limits);
    const parse = (...observations: object[]) => parseObservations(JSON.stringify({ observations }), request);
    assert.equal(parse(example, example).length, 1);
    assert.deepEqual(parse({ ...example, segments: [0] }, { ...example, segments: [1] })[0].segments, [0, 1]);
    for (const invalid of [{ match: 'unknown' }, { segments: [] }, { segments: [0, 0] },
        { state: 'done' }, { issueId: '1' }, { text: 'a'.repeat(601) }, { segments: [-1] }, { segments: [0.2] }])
        assert.throws(() => parse({ ...example, ...invalid }));
    assert.throws(() => parse(...Array(129).fill(example)));
    const wrong = { ...example, issue: 'i2', match: 'screen', segments: [0] };
    const screen = prepareRequest(scenario(cases[6]), limits);
    assert.equal(parseObservations(JSON.stringify({ observations: [wrong] }), screen)[0].match, 'ambiguous');
    const similar = prepareRequest(scenario(cases[1]), limits);
    assert.equal(parseObservations(JSON.stringify({ observations: [{ ...example, segments: [0] }] }), similar)[0].match, 'ambiguous');
});

test('retain unaligned speech, UTF-16 boundaries and original timestamps only for aligned evidence', () => {
    const c = scenario(cases[0]);
    c.text += ' Missing conclusion.';
    const request = prepareRequest(c, limits);
    assert.equal(request.info.alternate, 1);
    assert.equal(request.spans.at(-1)!.quote.trim(), 'Missing conclusion.');
    c.segments = [];
    c.text = 'a'.repeat(1023) + '😀' + ' ending';
    const fallback = prepareRequest(c, limits);
    assert.equal(fallback.spans.map(s => s.quote).join(''), c.text);
    assert.equal(fallback.spans[0].quote.length, 1023);
    const packet = observationPacket(JSON.stringify({ observations: cases[0].expected }), c, fallback, 1);
    assert.equal(packet.observations[0].evidence[1].startMs, null);
    assert.equal(packet.observations[0].evidence[1].firstChar, 1023);
});

test('reduce optional details before overflow, retain every issue, tail and immutable sources', () => {
    const c = scenario(cases[0]);
    for (const i of c.issues) i.additional!.description = 'я'.repeat(1600);
    const request = prepareRequest(c, limits);
    assert.equal(request.issues[0].description?.length, 700);
    const tight = prepareRequest(c, { ...limits, contextTokens: request.info.approximateInputTokens + 6000 });
    assert.equal(tight.info.state, 'ready');
    assert.equal(tight.info.descriptionLimit, 400);
    assert.equal(tight.issues.length, 2);
    assert.equal(tight.spans.at(-1)!.quote, c.segments.at(-1)!.text);
    assert.equal(c.issues[0].additional?.description.length, 1600);
});

test('unmatched negation keeps its position and ambiguous identities remain outside verified history', () => {
    const c = scenario(cases[0]);
    c.segments[0].text = c.segments[0].text.replace('не можем', 'можем');
    c.issues[0].candidateIds.push('9999');
    const req = prepareRequest(c, limits);
    const input = JSON.parse(req.messages[1].content);
    assert.deepEqual(input.alternate, [[2, ' не ', 0, 4]]);
    const packet = observationPacket(JSON.stringify({ observations: cases[0].expected }), c, req, 1);
    assert.equal(packet.mentions[0].resolution.link, 'candidate');
    assert.equal(packet.mentions[0].resolution.issueId, null);
    assert.throws(() => parseObservations('{"observations":[{}],"observations":[]}', req));
});

test('diagnose rejected observations by safe code and zero-based row without leaking response data', () => {
    const c = scenario(cases[0]);
    const request = prepareRequest(c, limits);
    const good = cases[0].expected[0];
    const check = (raw: string, reason: string, index?: number) => {
        assert.throws(() => parseObservations(raw, request), (error: unknown) =>
            error instanceof ObservationError && error.reason === reason && error.index === index &&
            !JSON.stringify(error).includes('PRIVATE') && !error.message.includes('PRIVATE'));
        assert.throws(() => observationPacket(raw, c, request, 10), { code: 'invalid' });
    };
    check('PRIVATE', 'json');
    check('{"observations":[],"observations":[]}', 'duplicate-field');
    check('{"observations":[{"text":"PRIVATE","text":"x"}]}', 'duplicate-field');
    check('{"observations":null}', 'envelope');
    check('x'.repeat(131073), 'size');
    const invalid: Record<string, object> = {
        fields: { PRIVATE: true }, issue: { issue: 'PRIVATE' }, kind: { kind: 'PRIVATE' },
        certainty: { certainty: 'likely' }, match: { match: 'direct' }, state: { state: null },
        text: { text: '' }, segments: { segments: [] }, 'duplicate-segment': { segments: [0, 0] },
        'unknown-segment': { segments: [1000] }, 'conflicting-duplicate': { kind: 'dependency' },
    };
    for (const [reason, patch] of Object.entries(invalid))
        check(JSON.stringify({ observations: [good, { ...good, ...patch }] }), reason, 1);
});

test('recover a mislabelled match only with independent evidence from the cited rows', () => {
    function resolve(index: number, patch: object = {}) {
        const c = scenario(cases[index]);
        const req = prepareRequest(c, limits);
        const row = { ...cases[index].expected[0], match: 'explicit', ...patch };
        return parseObservations(JSON.stringify({ observations: [row] }), req)[0].match;
    }
    assert.equal(resolve(0), 'semantic');
    assert.equal(resolve(0, { match: 'screen' }), 'semantic');
    assert.equal(resolve(0, { segments: [1] }), 'ambiguous');
    assert.equal(resolve(0, { match: 'ambiguous' }), 'ambiguous');
    assert.equal(resolve(0, { issue: 'i2' }), 'ambiguous');
    assert.equal(resolve(1), 'ambiguous');
    assert.equal(resolve(4), 'semantic');
    assert.equal(resolve(5), 'screen');
    assert.equal(resolve(6, { issue: 'i2' }), 'ambiguous');
    assert.equal(resolve(8, { segments: [1] }), 'ambiguous');
    assert.equal(resolve(9), 'semantic');
});

test('one disputed assignment does not drop an independently supported fact', () => {
    const c = scenario(cases[0]);
    const req = prepareRequest(c, limits);
    const good = cases[0].expected[0];
    const raw = JSON.stringify({ observations: [good, { ...good, issue: 'i2', match: 'explicit' }] });
    const packet = observationPacket(raw, c, req, 10);
    assert.deepEqual(packet.mentions.map(m => m.resolution.issueId), ['8000', null]);
    assert.deepEqual(packet.mentions.map(m => m.resolution.link), ['verified', 'ambiguous']);
    assert.equal(packet.observations.length, 2);
    assert.deepEqual(packet.observations[0].evidence.map(e => e.quote), cases[0].speech);
});
