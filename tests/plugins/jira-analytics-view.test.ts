import test from 'node:test';
import assert from 'node:assert/strict';
import type { JiraProjectIssue } from '../../src/plugin-sdk';
import type { PeriodSelection, SampleFilters, ScatterplotPoint } from '../../src/plugins/jira-analytics/model';
import { reconstructHistory } from '../../src/plugins/jira-analytics/history';
import { calculateCycleTime } from '../../src/plugins/jira-analytics/cycle-time';
import { buildCatalog } from '../../src/plugins/jira-analytics/catalog';
import { resolveSettings } from '../../src/plugins/jira-analytics/settings';
import { calendarRange, pointsRange } from '../../src/plugins/jira-analytics/frontend/range.js';
import { buildSample } from '../../src/plugins/jira-analytics/frontend/sample.js';

const day = 86_400_000;
const dec31 = Date.parse('2026-12-31T12:00:00Z');
const wide = { startMs: 0, endMs: Date.UTC(2027, 0, 1) };
const filters: SampleFilters = {
    typeIds: ['1', '2'], priorityIds: [null, '5', '6'], includeUnknownPriority: true, excludedResolutionIds: [],
};

function custom(startDate: string, endDate = startDate, timeZone = 'UTC') {
    return calendarRange({ preset: 'custom', startDate, endDate }, { nowMs: dec31, timeZone });
}
function assertRange(result: ReturnType<typeof calendarRange>, start: string, end: string) {
    assert.deepEqual(result, { state: 'valid', startMs: Date.parse(start), endMs: Date.parse(end) });
}
function point(id: number | string, cycleMs: number, overrides: Partial<ScatterplotPoint> = {}): ScatterplotPoint {
    return {
        issueId: String(id), typeId: '1', priorityId: '5', resolutionId: '10',
        completionMs: Date.UTC(2026, 6, 10), cycleMs, cycleDays: cycleMs / day, ...overrides,
    };
}

test('relative presets can read a covered prefix through the snapshot verification time', () => {
    const nowMs = Date.parse('2026-12-26T14:00:00Z');
    const checkedAtMs = Date.parse('2026-12-25T21:28:00Z');
    for (const preset of ['last-30-days', 'last-3-months', 'last-6-months', 'last-12-months'] as const) {
        const requested = calendarRange({ preset }, { timeZone: 'UTC', nowMs });
        assert.equal(requested.state, 'valid');
        const snapshot = { startMs: preset === 'last-30-days' ? Date.UTC(2026, 8, 26) : requested.startMs,
            endMs: Date.UTC(2026, 11, 26), checkedAtMs, statusIds: ['8', '9'] };
        if (preset === 'last-30-days') assert.equal(requested.startMs, Date.UTC(2026, 10, 27));
        assert.deepEqual(pointsRange(requested, preset, snapshot, ['8']), { startMs: requested.startMs, endMs: checkedAtMs });
        assert.equal(pointsRange(requested, 'custom', snapshot, ['8']), requested);
        assert.equal(pointsRange(requested, preset, snapshot, ['99']), requested);
        assert.equal(pointsRange(requested, preset, { ...snapshot, startMs: requested.startMs + 1 }, ['8']), requested);
        assert.equal(pointsRange(requested, preset, { ...snapshot, checkedAtMs: requested.startMs }, ['8']), requested);
        const historical = { ...snapshot, endMs: checkedAtMs - 1 };
        assert.equal(pointsRange(requested, preset, historical, ['8']).endMs, historical.endMs);
    }
});

test('points count a user exclusion once and distinguish unknown fields, conflicts and out-of-range data', () => {
    const typeOne = point(1, day, { typeId: '4', priorityId: '6', resolutionId: '10' });
    const typeTwo = point(2, day, { typeId: '7' });
    const data = buildSample([typeOne, typeOne, typeTwo, point(3, day, { resolutionId: undefined }),
        point(4, day, { priorityId: undefined }), point(5, day), point(5, day + 1),
        point(6, day, { completionMs: wide.endMs, typeId: '4' }), point(7, day, { resolutionId: null })], wide,
    { typeIds: ['1'], priorityIds: ['5'], excludedResolutionIds: ['10'], includeUnknownPriority: false }, []);
    assert.equal(data.filteredOut, 2);
    assert.deepEqual(data.exclusions, { unknownPriority: 1, unknownResolution: 1, conflictingIssues: 1 });
    assert.equal(data.kpis.completedIssues, 1);
});

test('rolling presets include today and shift the exclusive calendar boundary', () => {
    for (const [preset, start] of [
        ['last-30-days', '2026-12-01T21:00:00Z'], ['last-3-months', '2026-09-30T21:00:00Z'],
        ['last-6-months', '2026-06-30T21:00:00Z'], ['last-12-months', '2025-12-31T21:00:00Z'],
    ] as const) {
        assertRange(calendarRange({ preset }, { nowMs: dec31, timeZone: 'Europe/Moscow' }), start, '2026-12-31T21:00:00Z');
    }
    const now = (date: string) => ({ nowMs: Date.parse(date), timeZone: 'UTC' });
    assertRange(calendarRange({ preset: 'last-3-months' }, now('2024-05-30T12:00:00Z')),
        '2024-02-29T00:00:00Z', '2024-05-31T00:00:00Z');
    assertRange(calendarRange({ preset: 'last-3-months' }, now('2025-05-30T12:00:00Z')),
        '2025-02-28T00:00:00Z', '2025-05-31T00:00:00Z');
    assertRange(calendarRange({ preset: 'last-30-days' }, now('2026-01-03T12:00:00Z')),
        '2025-12-05T00:00:00Z', '2026-01-04T00:00:00Z');
    assertRange(calendarRange({ preset: 'last-30-days' }, { nowMs: Date.parse('2026-12-31T23:30:00Z'), timeZone: 'Asia/Kolkata' }),
        '2026-12-02T18:30:00Z', '2027-01-01T18:30:00Z');
});

test('custom calendar dates validate and include both endpoints across timezone transitions', () => {
    assertRange(custom('2024-02-29', '2024-03-01'), '2024-02-29T00:00:00Z', '2024-03-02T00:00:00Z');
    assertRange(custom('2026-03-08', undefined, 'America/New_York'), '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z');
    assertRange(custom('2026-11-01', undefined, 'America/New_York'), '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z');
    assertRange(custom('2018-11-04', undefined, 'America/Sao_Paulo'), '2018-11-04T03:00:00Z', '2018-11-05T02:00:00Z');
    assert.deepEqual(custom('2026-02-29'), { state: 'invalid', reason: 'invalid-date' });
    assert.deepEqual(custom('2026-04-31'), { state: 'invalid', reason: 'invalid-date' });
    assert.deepEqual(custom('2026-4-3'), { state: 'invalid', reason: 'invalid-date' });
    assert.deepEqual(custom(''), { state: 'invalid', reason: 'invalid-date' });
    assert.deepEqual(custom('2026-04-03', '2026-04-01'), { state: 'invalid', reason: 'reversed-range' });
    assert.deepEqual(custom('2011-12-30', undefined, 'Pacific/Apia'), { state: 'invalid', reason: 'empty-range' });
    assert.deepEqual(custom('2026-04-03', undefined, 'invalid/zone'), { state: 'invalid', reason: 'invalid-time-zone' });
    assert.deepEqual(calendarRange({ preset: 'last-30-days' }, { nowMs: NaN, timeZone: 'UTC' }),
        { state: 'invalid', reason: 'invalid-reference' });
});

test('completion date alone selects a point; work before the range is counted', () => {
    const createdMs = Date.UTC(2026, 3, 1);
    const completionMs = Date.UTC(2026, 6, 10);
    const issue: JiraProjectIssue = {
        id: '90071992547409931234567890', key: 'TEST-1', summary: 'Fixture', projectId: '99',
        createdMs, updatedMs: completionMs, type: { id: '1', name: 'Standard', hierarchyLevel: 0 },
        status: { id: '8', name: 'Done' }, priority: null,
    };
    const restored = reconstructHistory({ issue, asOfMs: completionMs + day }, {
        complete: true, events: [{ historyId: '92', itemIndex: 0, atMs: completionMs, fromId: '7', toId: '8' }],
    });
    const result = calculateCycleTime(restored, { completionIds: ['8'], cycleIds: ['7'] });
    assert.equal(result.state, 'point');
    for (const period of [{ preset: 'custom', startDate: '2026-07-10', endDate: '2026-07-10' },
        { preset: 'last-6-months' }] satisfies PeriodSelection[]) {
        const range = calendarRange(period, { nowMs: dec31, timeZone: 'UTC' });
        assert.equal(range.state, 'valid');
        const view = buildSample([result.point, { ...result.point }], range, filters, []);
        assert.equal(view.kpis.completedIssues, 1);
        assert.equal(view.points[0].issueId, issue.id);
        assert.equal(view.kpis.medianMs, 100 * day);
    }
    const before = custom('2026-07-01', '2026-07-09');
    assert.equal(before.state, 'valid');
    assert.equal(buildSample([result.point], before, filters, []).kpis.completedIssues, 0);
});

test('Cycle Time uses elapsed hours on 23-hour and 25-hour calendar days', () => {
    for (const [created, completed, date, expectedHours] of [
        ['2026-03-08T00:00:00-05:00', '2026-03-09T00:00:00-04:00', '2026-03-09', 23],
        ['2026-11-01T00:00:00-04:00', '2026-11-02T00:00:00-05:00', '2026-11-02', 25],
    ] as const) {
        const createdMs = Date.parse(created), completionMs = Date.parse(completed);
        const issue: JiraProjectIssue = {
            id: '1', projectId: '2', key: 'TEST-1', summary: 'Fixture',
            createdMs, updatedMs: completionMs, status: { id: '8', name: 'Done' },
            type: { id: '1', name: 'Task', hierarchyLevel: 0 }, priority: null,
        };
        const history = reconstructHistory({ issue, asOfMs: completionMs + day }, {
            complete: true, events: [{ historyId: '1', itemIndex: 0, atMs: completionMs, fromId: '7', toId: '8' }],
        });
        const result = calculateCycleTime(history, { completionIds: ['8'], cycleIds: ['7'] });
        assert.equal(result.state, 'point');
        const range = custom(date, date, 'America/New_York');
        assert.equal(range.state, 'valid');
        assert.equal(result.point.completionMs, range.startMs);
        const sample = buildSample([result.point], range, filters, [50]);
        assert.equal(sample.kpis.medianMs, expectedHours * 3_600_000);
        assert.equal(result.point.cycleDays, expectedHours / 24);
    }
});

test('only filtered points participate, with missing resolution and priority distinct from null', () => {
    const catalog = buildCatalog({
        types: [{ id: '1', name: 'Task', hierarchyLevel: 0 }, { id: '2', name: 'Custom epic', hierarchyLevel: 1 }],
        priorities: [{ id: '5', name: 'Urgent' }, { id: '6', name: 'Low' }],
    });
    const points = [
        point(1, 2000, { resolutionId: null, priorityId: null }),
        point(2, 3000, { resolutionId: undefined, priorityId: null }),
        point(3, 4000, { priorityId: '6', typeId: '2' }),
        point(4, 5000, { resolutionId: '11', priorityId: undefined }),
        point(5, 6000, { resolutionId: '10' }),
        point(6, 7000, { completionMs: wide.endMs }),
        point(7, 8000, { completionMs: wide.startMs }),
    ];
    const defaults = buildSample(points, wide, resolveSettings(catalog).filters, [50]);
    assert.deepEqual(defaults.sortedCycleMs, [2000, 3000, 5000, 6000, 8000]);
    const excluded = resolveSettings(catalog, {
        types: { mode: 'defaults', include: ['2'] },
        priorities: { mode: 'explicit', ids: [null, '6'] },
        excludedResolutionIds: ['10'],
    });
    const view = buildSample(points, wide, excluded.filters, [50]);
    assert.deepEqual(view.sortedCycleMs, [2000]);
    assert.equal(view.exclusions.unknownResolution, 1);
    assert.equal(view.exclusions.unknownPriority, 1);
    const noResolution = resolveSettings(catalog, { excludedResolutionIds: [null] });
    assert.deepEqual(buildSample(points, wide, noResolution.filters, []).sortedCycleMs, [5000, 6000, 8000]);
    assert.deepEqual(buildSample(points, wide, { ...filters, typeIds: ['2'] }, []).sortedCycleMs, [4000]);
});

test('nearest rank yields the control example without interpolating the median', () => {
    const points = [point(1, 9 * day), point(2, day / 4), point(3, 2 * day), point(4, day)];
    const original = structuredClone(points);
    const view = buildSample(points, wide, filters, [30, 50, 70, 85, 95, 98]);
    assert.deepEqual(view.sortedCycleMs, [day / 4, day, 2 * day, 9 * day]);
    assert.deepEqual(view.percentiles, { 30: day, 50: day, 70: 2 * day, 85: 9 * day, 95: 9 * day, 98: 9 * day });
    assert.deepEqual(view.kpis, { completedIssues: 4, medianMs: day, p85Ms: 9 * day, p95Ms: 9 * day });
    assert.deepEqual(view.lines.map(({ rank, cycleMs }) => [rank, cycleMs / day]), [[30, 1], [50, 1], [70, 2], [85, 9], [95, 9], [98, 9]]);
    const hidden = buildSample([...points].reverse(), wide, filters, []);
    assert.deepEqual(hidden.kpis, view.kpis);
    assert.deepEqual(hidden.points, view.points);
    assert.deepEqual(hidden.lines, []);
    assert.deepEqual(points, original);
});

test('nearest rank handles empty, single, odd, repeated and outlying observations', () => {
    const allRanks = [30, 50, 70, 85, 95, 98] as const;
    const empty = buildSample([], wide, filters, allRanks);
    assert.deepEqual(empty.kpis, { completedIssues: 0, medianMs: null, p85Ms: null, p95Ms: null });
    assert.deepEqual(empty.percentiles, {});
    assert.deepEqual(empty.lines, []);
    assert.equal(empty.smallSample, false);
    const single = buildSample([point(1, 0)], wide, filters, allRanks);
    assert.deepEqual(Object.values(single.percentiles), [0, 0, 0, 0, 0, 0]);
    assert.equal(single.smallSample, true);
    const pair = buildSample([point(1, 9 * day), point(2, 0)], wide, filters, allRanks);
    assert.deepEqual(Object.values(pair.percentiles), [0, 0, 9 * day, 9 * day, 9 * day, 9 * day]);
    const odd = buildSample([point(1, 1_000_000 * day), point(2, 2), point(3, 0), point(4, 2), point(5, 1)], wide, filters, allRanks);
    assert.deepEqual(Object.values(odd.percentiles), [1, 2, 2, 1_000_000 * day, 1_000_000 * day, 1_000_000 * day]);
    for (const [n, answers] of [
        [19, [6, 10, 14, 17, 19, 19]], [20, [6, 10, 14, 17, 19, 20]], [100, [30, 50, 70, 85, 95, 98]],
    ] as const) {
        const rows = Array.from({ length: n }, (_, i) => point(i + 1, n - i));
        const view = buildSample(rows, wide, filters, allRanks);
        assert.deepEqual(Object.values(view.percentiles), answers);
        assert.equal(view.smallSample, n <= 19);
    }
});

test('generated permutations and line selections preserve KPI and monotone nearest ranks', () => {
    const allRanks = [30, 50, 70, 85, 95, 98] as const;
    for (let n = 1; n <= 50; n++) {
        const points = Array.from({ length: n }, (_, i) => point(i + 1, (i * 13 + n * 29) % 87));
        const skewed = [...points.slice(2), ...points.slice(0, 2)].reverse();
        const all = buildSample(points, wide, filters, allRanks);
        const hidden = buildSample(skewed, wide, filters, [95]);
        assert.deepEqual(all.kpis, hidden.kpis);
        assert.deepEqual(all.sortedCycleMs, hidden.sortedCycleMs);
        const ranks = Object.values(all.percentiles);
        ranks.forEach((value, i) => assert.ok(i === 0 || value >= ranks[i - 1]));
        assert.deepEqual(all, buildSample(points, wide, filters, allRanks));
    }
});

test('conflicting duplicate issue versions never publish order-dependent points', () => {
    const points = [point(1, 1), point(1, 900), point(2, 3)];
    const sample = buildSample(points, wide, filters, []);
    assert.deepEqual(sample.sortedCycleMs, [3]);
    assert.equal(sample.exclusions.conflictingIssues, 1);
    assert.deepEqual(sample, buildSample([...points].reverse(), wide, filters, []));
});

test('checkbox preferences preserve empty and explicit sets, and defaults apply to new Jira IDs', async () => {
    const { optionSelection } = await import('../../src/plugins/jira-analytics/frontend/filters.js');
    const catalog = buildCatalog({
        types: [
            { id: '1', name: 'Renamed task', hierarchyLevel: 0 },
            { id: '2', name: 'Custom epic', hierarchyLevel: 1 },
            { id: '3', name: 'New task', hierarchyLevel: 0 },
            { id: '4', name: 'Subtask', hierarchyLevel: -1 },
        ],
        priorities: [{ id: '7', name: 'Renamed' }, { id: '8', name: 'New priority' }],
    });
    const types = optionSelection(['2'], 2, ['1']);
    const priorities = optionSelection([null], 2, [null, '7']);
    assert.deepEqual(resolveSettings(catalog, { types, priorities }).filters, {
        typeIds: ['2', '3'], priorityIds: [null, '8'], includeUnknownPriority: false, excludedResolutionIds: [],
    });
    const empty = optionSelection([], 2, [null, '7']);
    assert.deepEqual(resolveSettings(catalog, { priorities: empty }).filters.priorityIds, []);
    const explicit = optionSelection([null], 2, [null, '7'], empty);
    assert.deepEqual(resolveSettings(catalog, { priorities: explicit }).filters.priorityIds, [null]);
    const all = optionSelection([null, '7'], 2, [null, '7'], explicit);
    assert.deepEqual(resolveSettings(catalog, { priorities: all }).filters.priorityIds, [null, '7', '8']);
});
