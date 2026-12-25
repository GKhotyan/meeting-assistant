import test from 'node:test';
import assert from 'node:assert/strict';
import type { JiraProjectIssue, JiraStatusChange } from '../../src/plugin-sdk';
import { reconstructHistory } from '../../src/plugins/jira-analytics/history';
import { calculateCycleTime, formatDuration } from '../../src/plugins/jira-analytics/cycle-time';

const day = 86_400_000;
const minute = 60_000;
const created = Date.UTC(2026, 3, 1);
const [work, review, hold, testStatus, done, closed, queue] = ['10', '11', '12', '13', '14', '15', '16'];
const issueId = '90071992547409931234567890';

function event(id: string, fromId: string | null, toId: string | null, elapsed: number, itemIndex = 0): JiraStatusChange {
    return { historyId: id, itemIndex, fromId, toId, atMs: created + elapsed };
}

function snapshot(statusId: string, updatedAfter: number, asOfAfter = updatedAfter + day) {
    const issue: JiraProjectIssue = {
        id: issueId, projectId: '51', key: 'TEST-1', summary: 'Fixture',
        type: { id: '60', name: 'Standard', hierarchyLevel: 0 },
        status: { id: statusId, name: 'Fixture status' },
        createdMs: created, updatedMs: created + updatedAfter,
    };
    return { issue, asOfMs: created + asOfAfter };
}

function history(events: readonly JiraStatusChange[], statusId = done, elapsed = 20 * day) {
    return reconstructHistory(snapshot(statusId, elapsed), { events, complete: true });
}

function calculation(restored: ReturnType<typeof history>, cycleIds = [work], completionIds = [done]) {
    return calculateCycleTime(restored, { cycleIds, completionIds });
}

function measured(result: ReturnType<typeof calculation>) {
    assert.equal(result.state, 'point');
    return result;
}

function exclusionReason(result: ReturnType<typeof calculation>) {
    assert.notEqual(result.state, 'point');
    if (result.state === 'point') assert.fail('Expected the issue to be excluded');
    return result.reason;
}

test('reconstructs revisits and includes only selected elapsed time in the 7d/14d example', () => {
    const events = [
        event('9', work, review, 3 * day), event('8', review, hold, 4 * day),
        event('7', hold, work, 11 * day), event('6', work, testStatus, 13 * day),
        event('5', testStatus, done, 14 * day),
    ];
    const restored = history(Object.freeze([...events].reverse()));
    const result = measured(calculation(restored, [work, review, testStatus]));
    assert.equal(result.point.issueId, issueId);
    assert.equal(result.initialStatusId, work);
    assert.equal(result.firstWorkMs, created);
    assert.equal(result.point.cycleMs, 7 * day);
    assert.equal(result.point.cycleDays, 7);
    assert.equal(result.point.completionMs, created + 14 * day);
    assert.deepEqual(result.byStatus, [
        { statusId: work, durationMs: 5 * day }, { statusId: review, durationMs: day },
        { statusId: testStatus, durationMs: day },
    ]);
    assert.deepEqual(result.intervals.map(({ statusId, startMs, endMs, included, current }) =>
        [statusId, (startMs - created) / day, (endMs - created) / day, included, current]), [
        [work, 0, 3, true, false], [review, 3, 4, true, false], [hold, 4, 11, false, false],
        [work, 11, 13, true, false], [testStatus, 13, 14, true, false], [done, 14, 21, false, true],
    ]);
    assert.equal(measured(calculation(restored, [work, review, hold, testStatus])).point.cycleMs, 14 * day);
});

test('counts reopenings and identifies the last entry into the selected completion group', () => {
    const events = [
        event('1', work, done, 2 * day), event('2', done, closed, 6 * day),
        event('3', closed, work, 7 * day), event('4', work, done, 10 * day), event('5', done, closed, 11 * day),
    ];
    const restored = history(events, closed);
    const both = measured(calculation(restored, [work, done, closed], [done, closed]));
    assert.equal(both.point.cycleMs, 5 * day);
    assert.equal(both.point.completionMs, created + 10 * day);
    assert.equal(both.reopenCount, 1);
    assert.deepEqual(both.intervals.filter(i => i.included).map(i => i.endMs - i.startMs), [2 * day, 3 * day]);
    const closedOnly = measured(calculation(restored, [work, done, closed], [closed]));
    assert.equal(closedOnly.point.cycleMs, 10 * day);
    assert.equal(closedOnly.point.completionMs, created + 11 * day);
    assert.equal(closedOnly.reopenCount, 1);
    assert.equal(exclusionReason(calculation(history(events.slice(0, 3), work), [work], [done, closed])), 'not-completed');
});

test('initial status, no history, zero-length visits and missing visits are distinct', () => {
    assert.equal(exclusionReason(calculation(history([]))), 'no-completion-transition');
    assert.equal(exclusionReason(calculation(history([], work))), 'not-completed');
    assert.equal(exclusionReason(calculation(history([event('1', null, done, 0)]))), 'no-completion-transition');
    assert.equal(exclusionReason(calculation(history([event('1', queue, done, 0)]))), 'no-time-in-selected-statuses');
    const zero = measured(calculation(history([event('1', work, done, 0)])));
    assert.equal(zero.point.cycleMs, 0);
    assert.equal(zero.firstWorkMs, created);
    assert.equal(zero.intervals[0].included, true);
    const assigned = measured(calculation(history([event('1', work, done, 0), event('2', null, work, 0)])));
    assert.deepEqual(assigned.intervals, zero.intervals);
    assert.equal(exclusionReason(calculation(history([]), [work], [])), 'no-completion-statuses');
    assert.equal(exclusionReason(calculation(history([]), [done], [done])), 'no-working-statuses');
});

test('same-time ordering uses the chain, keeps distinct events and accepts a forced detour', () => {
    const events = [
        event('1', work, done, 100), event('99', review, work, 100),
        event('1', work, review, 100, 2), event('42', work, work, 5),
    ];
    const result = measured(calculation(history([...events, { ...events[1] }]), [work, review]));
    assert.deepEqual(result.transitions.map(e => [e.fromId, e.toId]), [
        [work, work], [work, review], [review, work], [work, done],
    ]);
    assert.deepEqual(result.intervals.filter(i => i.included).map(i => i.endMs - i.startMs), [5, 95, 0, 0]);
    assert.equal(result.point.cycleMs, 100);
    assert.equal(result.reopenCount, 0);
    const repeats = history([
        event('1', work, review, 0), event('2', review, work, 0), event('3', work, review, 0),
        event('4', review, work, 0), event('5', work, done, 0),
    ]);
    assert.equal(measured(calculation(repeats)).transitions.length, 5);
});

test('ambiguous ties, missing pages, malformed snapshots and broken histories request verification', () => {
    const ambiguous = [
        event('1', work, review, 10), event('2', review, work, 10),
        event('3', work, hold, 10), event('4', hold, work, 10), event('5', work, done, 10),
    ];
    const fixtures = [
        [ambiguous, 'ambiguous-order'],
        [[event('1', work, done, -1)], 'invalid-event'],
        [[event('1', work, done, 22 * day)], 'invalid-event'],
        [[event('1', work, done, 20 * day + 1)], 'invalid-event'],
        [[event('1', null, done, 1)], 'invalid-event'],
        [[event('1', work, null, 1)], 'invalid-event'],
        [[event('1', 'invalid', done, 1)], 'invalid-event'],
        [[event('1', work, done, 0.5)], 'invalid-event'],
        [[event('', work, done, 0)], 'invalid-event'],
        [[event('1', work, done, 0, -1)], 'invalid-event'],
        [[event('1', work, review, 1), event('1', review, done, 2)], 'conflicting-event'],
        [[event('1', work, review, 1), event('2', hold, done, 2)], 'discontinuous'],
        [[event('1', work, review, 1)], 'status-mismatch'],
    ] as const;
    for (const [events, reason] of fixtures) {
        const restored = history(events);
        assert.deepEqual(restored, { state: 'incomplete', reason, retry: 'reload-history' });
        assert.equal(exclusionReason(calculation(restored)), 'incomplete-issue-history');
    }
    const source = snapshot(done, day);
    assert.deepEqual(reconstructHistory(source, { events: [], complete: false }),
        { state: 'incomplete', reason: 'partial-history', retry: 'reload-history' });
    for (const invalid of [{ ...source, asOfMs: created - 1 }, { ...source, issue: { ...source.issue, id: 'x' } }]) {
        assert.deepEqual(reconstructHistory(invalid, { events: [], complete: true }),
            { state: 'incomplete', reason: 'invalid-snapshot', retry: 'recheck-snapshot' });
    }
});

test('Nave fixture matches independently calculated milliseconds and labels for each selection', () => {
    const statuses = [
        ['101', 'BACKEND DEV', 21, 2, 24], ['102', 'BACKEND DONE', 1, 12, 5],
        ['103', 'FRONT DEV', 16, 3, 14], ['104', 'FRONT REVIEW', 6, 19, 47],
        ['105', 'READY FOR TEST', 0, 0, 27], ['106', 'In Test', 1, 1, 38],
        ['107', 'Открыто повторно', 2, 20, 22],
    ] as const;
    let elapsed = 0;
    const events = statuses.map(([id, name, d, h, m], index) => {
        elapsed += d * day + (h * 60 + m) * minute;
        return { ...event(String(index + 1), id, statuses[index + 1]?.[0] ?? done, elapsed), fromLabel: name };
    });
    const restored = history(events, done, 60 * day);
    const ids = statuses.map(([id]) => id);
    for (const [selection, expectedMs, expectedLabel] of [
        [ids, 4_276_620_000, '49d 11h 57m'],
        [ids.slice(1), 2_453_580_000, '28d 9h 33m'],
        [['101', '103'], 3_217_080_000, '37d 5h 38m'],
        [['105'], 1_620_000, '27m'],
    ] as const) {
        const result = measured(calculation(restored, [...selection]));
        assert.equal(result.point.cycleMs, expectedMs);
        assert.equal(formatDuration(result.point.cycleMs), expectedLabel);
        assert.equal(result.reopenCount, 0);
    }
    assert.equal(exclusionReason(calculation(restored, [])), 'no-working-statuses');
});

test('duration formatting truncates once at display time', () => {
    for (const [ms, label] of [
        [183_600_001, '2d 3h'], [86_400_000, '1d'], [18_420_000, '5h 7m'],
        [60_001, '1m'], [59_999, '<1m'], [0, '0m'],
    ] as const) assert.equal(formatDuration(ms), label);
    const result = measured(calculation(history([
        event('1', work, review, 31_000), event('2', review, work, 35_000), event('3', work, done, 66_001),
    ])));
    assert.equal(result.point.cycleMs, 62_001);
    assert.equal(formatDuration(result.point.cycleMs), '1m');
});

test('deterministic generated histories preserve sums, interval bounds and status monotonicity', () => {
    let seed = 0x31a5;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let trial = 0; trial < 100; trial++) {
        const statuses = [work, review, hold, done, closed];
        let current = statuses[random() % statuses.length];
        let elapsed = 0;
        const events: JiraStatusChange[] = [];
        for (let step = 0; step < 3 + trial % 20; step++) {
            const next = statuses[random() % statuses.length];
            elapsed += 1 + random() % day;
            events.push(event(String(step + 1), current, next, elapsed));
            current = next;
        }
        events.push(event('90', current, work, ++elapsed), event('91', work, done, ++elapsed));
        const source = history(events, done, elapsed);
        const duplicate = history([...events].reverse().concat(events), done, elapsed);
        const all = measured(calculation(source, [work, review, hold], [done, closed]));
        const workOnly = measured(calculation(source, [work], [done, closed]));
        assert.deepEqual(calculation(duplicate, [work, review, hold], [done, closed]), all);
        assert.deepEqual(calculation(source, [work, review, hold], [done, closed]), all);
        assert.ok(all.point.cycleMs >= workOnly.point.cycleMs && workOnly.point.cycleMs > 0);
        const reviewOnly = calculation(source, [review], [done, closed]);
        if (reviewOnly.state === 'point') assert.ok(reviewOnly.point.cycleMs <= all.point.cycleMs);
        else assert.equal(reviewOnly.reason, 'no-time-in-selected-statuses');
        assert.equal(all.point.completionMs, created + elapsed);
        assert.ok(all.point.cycleMs <= elapsed);
        assert.equal(all.point.cycleMs, all.byStatus.reduce((n, item) => n + item.durationMs, 0));
        assert.equal(all.point.cycleMs, all.intervals.reduce((n, item) => n + (item.included ? item.endMs - item.startMs : 0), 0));
        all.intervals.forEach((interval, i) => {
            assert.ok(interval.endMs >= interval.startMs);
            assert.equal(interval.startMs, all.intervals[i - 1]?.endMs ?? created);
        });
    }
});

test('large tied groups retain all events without searching permutations', () => {
    const events = Array.from({ length: 10_000 }, (_, i) =>
        event(String(i + 1), i % 2 === 0 ? work : review, i % 2 === 0 ? review : work, 0));
    const result = measured(calculation(history([event('10001', work, done, 0), ...events]), [work, review]));
    assert.equal(result.point.cycleMs, 0);
    assert.equal(result.transitions.length, 10_001);
    assert.deepEqual(result.transitions.filter(edge => edge.fromId === work && edge.toId === review)
        .slice(0, 3).map(edge => edge.historyId), ['1', '3', '5']);
    assert.equal(result.transitions.at(-1)?.toId, done);
});

test('excludes subtasks and unverified types before preparing a scatterplot point', () => {
    const source = snapshot(done, day);
    const changes = { complete: true, events: [event('1', work, done, day)] };
    for (const [type, reason] of [
        [{ id: '60', name: 'Custom', hierarchyLevel: -1 }, 'subtask'],
        [{ id: '60', name: 'Custom', subtask: true }, 'subtask'],
        [{ id: '60', name: 'Custom' }, 'unverified-issue-type'],
    ] as const) {
        const restored = reconstructHistory({ ...source, issue: { ...source.issue, type } }, changes);
        assert.equal(exclusionReason(calculation(restored)), reason);
    }
    const restored = reconstructHistory({ ...source, issue: {
        ...source.issue, type: { id: '60', name: 'Custom', subtask: false }, priority: null,
    } }, changes);
    const result = measured(calculation(restored));
    assert.equal(result.point.priorityId, null);
    assert.equal(Object.hasOwn(result.point, 'resolutionId'), false);
});

test('matching Jira type metadata can resolve missing snapshot hierarchy', () => {
    const source = snapshot(done, day);
    const restored = reconstructHistory({
        ...source, issue: { ...source.issue, type: { id: '60', name: 'Custom' } },
    }, { complete: true, events: [event('1', work, done, day)] });
    const selection = { completionIds: [done], cycleIds: [work] };
    const catalogType = { id: '60', name: 'Renamed', hierarchyLevel: 0 };
    assert.equal(measured(calculateCycleTime(restored, selection, catalogType)).point.cycleMs, day);
    assert.equal(exclusionReason(calculateCycleTime(restored, selection, { ...catalogType, hierarchyLevel: -1 })), 'subtask');
    assert.equal(exclusionReason(calculateCycleTime(restored, selection, { ...catalogType, id: '61' })), 'unverified-issue-type');
});
