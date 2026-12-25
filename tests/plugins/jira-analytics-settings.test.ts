import test from 'node:test';
import assert from 'node:assert/strict';
import type { JiraIssueType, JiraProjectIssue, JiraStatus } from '../../src/plugin-sdk';
import { buildCatalog } from '../../src/plugins/jira-analytics/catalog';
import { resolveSettings } from '../../src/plugins/jira-analytics/settings';
import { evaluateCoverage } from '../../src/plugins/jira-analytics/coverage';

const status = (id: string, key: string, name = `Status ${id}`): JiraStatus =>
    ({ id, name, category: { id: '1', name: 'Category', key } });
const types: JiraIssueType[] = [
    { id: '1', name: 'Epic', hierarchyLevel: 0 },
    { id: '2', name: 'Initiative', hierarchyLevel: 1 },
    { id: '3', name: 'Story', hierarchyLevel: -1 },
    { id: '4', name: 'Parent', hierarchyLevel: 2 },
    { id: '5', name: 'Bug', subtask: true, hierarchyLevel: 0 },
    { id: '6', name: 'Task', subtask: false },
    { id: '7', name: 'Task' },
];
const statuses = [
    status('11', 'new'), status('12', 'indeterminate'), status('13', 'done'),
    status('14', 'done'), status('15', 'indeterminate'), status('16', 'new'),
    status('17', 'new'), status('18', 'new'), status('19', 'new'),
];

test('verified workflow order and category fallback produce deterministic proposals', () => {
    const make = (values: JiraStatus[], verifiedStatusOrder?: string[]) =>
        buildCatalog({ workflowStatuses: [{ ...types[0], statuses: values }], verifiedStatusOrder });
    const direct = resolveSettings(make(statuses));
    assert.deepEqual(direct.completionIds, ['13']);
    assert.equal(direct.completionSource, 'category');
    assert.deepEqual(direct.cycleIds, ['12', '15', '11', '14', '16', '17']);
    assert.deepEqual(resolveSettings(make([...statuses].reverse())), direct);
    const ordered = resolveSettings(make(statuses, ['11', '12', '13', '14', '15', '16', '17', '18', '19']));
    assert.deepEqual(ordered.completionIds, ['19']);
    assert.equal(ordered.completionSource, 'verified-order');
    assert.deepEqual(ordered.cycleIds, ['13', '14', '15', '16', '17', '18']);
    assert.deepEqual(resolveSettings(make(statuses, ['99'])), direct);
    const noDone = resolveSettings(make([statuses[0], statuses[1]]));
    assert.deepEqual(noDone.completionIds, []);
    assert.deepEqual(noDone.cycleIds, ['12', '11']);
    assert.equal(noDone.completionSource, 'manual');
    assert.deepEqual(direct.period, { preset: 'last-6-months' });
    assert.deepEqual(direct.visiblePercentiles, [50, 70, 85, 95, 98]);
    assert.deepEqual(direct.filters.excludedResolutionIds, []);
});

test('catalog retains observed, historical and saved IDs when current Jira names change', () => {
    const preferences = { completionIds: [], cycleIds: ['90', '91'], excludedResolutionIds: ['800', null] };
    const issue: JiraProjectIssue = {
        id: '901', key: 'TEST-1', projectId: '51', summary: 'Synthetic issue', type: types[0],
        status: { id: '91', name: 'Observed status' }, priority: { id: '70', name: 'Observed priority' },
        resolution: { id: '801', name: 'Observed resolution' }, createdMs: 1, updatedMs: 3,
    };
    const catalog = buildCatalog({
        workflowStatuses: [{ ...types[0], statuses: [status('11', 'done', 'Same'), status('12', 'new', 'Same')] }],
        issues: [issue], partial: true,
        events: [
            { historyId: '1', itemIndex: 0, atMs: 2, fromId: '90', fromLabel: 'Historical', toId: '11', toLabel: 'Old name' },
            { historyId: '2', itemIndex: 0, atMs: 3, fromId: '91', fromLabel: 'Old observed name', toId: '92' },
        ],
    }, { ...preferences, cycleIds: [...preferences.cycleIds, '93'] });
    assert.deepEqual(catalog.statuses.map(({ id, name, source }) => [id, name, source]), [
        ['11', 'Same', 'jira'], ['12', 'Same', 'jira'], ['90', 'Historical', 'historical'],
        ['91', 'Observed status', 'observed'], ['92', 'Unknown status (ID 92)', 'historical'],
        ['93', 'Unknown status (ID 93)', 'saved'],
    ]);
    assert.deepEqual(catalog.statusIdsByType.get('1'), ['11', '12']);
    assert.equal(catalog.partial, true);
    assert.deepEqual(catalog.resolutions.map(r => [r.id, r.source]), [['800', 'saved'], ['801', 'observed']]);
    assert.ok(catalog.priorities.some(priority => priority.id === '70' && priority.name === 'Observed priority'));
    const saved = resolveSettings(catalog, preferences);
    assert.deepEqual(saved.completionIds, []);
    assert.deepEqual(saved.cycleIds, ['90', '91']);
    const afterEdit = resolveSettings(catalog, { ...preferences, completionIds: ['91'] });
    assert.deepEqual(afterEdit.cycleIds, ['90', '91']);
    assert.deepEqual(afterEdit.overlappingStatusIds, ['91']);
    const empty = resolveSettings(catalog, { completionIds: ['11'], cycleIds: [], visiblePercentiles: [] });
    assert.deepEqual(empty.cycleIds, []);
    assert.deepEqual(empty.visiblePercentiles, []);
});

test('type hierarchy and priority defaults handle new options, overrides and explicit empty selections', () => {
    const priorities = [{ id: '20', name: 'Urgent' }, { id: '21', name: 'Low' }];
    const catalog = buildCatalog({ types, priorities });
    assert.deepEqual(catalog.types.map(type => [type.id, type.kind]), [
        ['1', 'standard'], ['2', 'epic'], ['4', 'standard'], ['6', 'epic-unknown'], ['7', 'subtask-unknown'],
    ]);
    assert.deepEqual(resolveSettings(catalog).filters, {
        typeIds: ['1', '4'], priorityIds: [null, '20', '21'], includeUnknownPriority: true, excludedResolutionIds: [],
    });
    const next = buildCatalog({
        types: [...types, { id: '8', name: 'Another', hierarchyLevel: 0 }, { id: '9', name: 'Another', hierarchyLevel: 1 }],
        priorities: [...priorities, { id: '22', name: 'New' }],
    });
    const overrides = resolveSettings(next, {
        types: { mode: 'defaults', include: ['2', '3', '6', '7'], exclude: ['4'] },
        priorities: { mode: 'defaults', exclude: ['21', null] },
    }).filters;
    assert.deepEqual(overrides.typeIds, ['1', '2', '6', '8']);
    assert.deepEqual(overrides.priorityIds, ['20', '22']);
    assert.equal(overrides.includeUnknownPriority, false);
    const explicit = resolveSettings(next, {
        types: { mode: 'explicit', ids: [] }, priorities: { mode: 'explicit', ids: ['20'] },
    }).filters;
    assert.deepEqual(explicit.typeIds, []);
    assert.deepEqual(explicit.priorityIds, ['20']);
});

test('priority colors favor contrasting Jira colors and survive collisions and catalog refresh', () => {
    const priorities = [
        { id: '20', name: 'Original', statusColor: '#123456' },
        { id: '21', name: 'Same color', statusColor: '#123456' },
        { id: '22', name: 'Too light', statusColor: '#eeeeee' },
        ...Array.from({ length: 20 }, (_, i) => ({ id: String(30 + i), name: 'Same name' })),
    ];
    const catalog = buildCatalog({ priorities });
    const colors = catalog.priorityColors;
    assert.equal(colors['20'], '#123456');
    assert.notEqual(colors['21'], '#123456');
    assert.notEqual(colors['22'], '#eeeeee');
    assert.equal(new Set(Object.values(colors)).size, priorities.length);
    assert.deepEqual(buildCatalog({ priorities: [...priorities].reverse() }).priorityColors, colors);
    const reduced = buildCatalog({
        priorities: [{ id: '21', name: 'Renamed', statusColor: '#123456' }, { id: '23', name: 'New' }],
        priorityColors: colors,
    });
    assert.equal(reduced.priorityColors['21'], colors['21']);
    assert.equal(reduced.priorityColors['20'], colors['20']);
    assert.ok(!Object.values(colors).includes(reduced.priorityColors['23']));
    assert.equal(reduced.priorities[0].name, 'No priority');
});

const month = (n: number) => Date.UTC(2026, n - 1, 1);
const range = (startMs: number, endMs: number) => ({ startMs, endMs });
const all = range(month(1), month(13));
const six = range(month(7), month(13));
const segment = (bounds: ReturnType<typeof range>, statusIds = ['13', '14'], checkedAtMs = month(13)) =>
    ({ ...bounds, statusIds, checkedAtMs, complete: true, queryVersion: '1' });

test('coverage handles narrowing and expansion independently by current completion status', () => {
    const fragments = [segment(six)];
    assert.equal(evaluateCoverage(fragments, range(month(10), month(13)), ['13', '14'], '1', month(13)).state, 'complete');
    assert.equal(evaluateCoverage(fragments, six, ['13'], '1', month(13)).state, 'complete');
    const expanded = evaluateCoverage(fragments, all, ['13'], '1', month(13));
    assert.equal(expanded.state, 'additional-data-required');
    assert.deepEqual(expanded.gaps, [{ statusId: '13', ...range(month(1), month(7)), reason: 'unverified' }]);
    const released = evaluateCoverage(fragments, six, ['13', '15'], '1', month(13));
    assert.deepEqual(released.gaps, [{ statusId: '15', ...six, reason: 'unverified' }]);
    assert.equal(evaluateCoverage(fragments, six, ['13'], '2', month(13)).state, 'additional-data-required');
});

test('coverage merges overlap and adjacency, reports partial histories and clips to each check time', () => {
    const pieces = [
        segment(range(month(11), month(13))),
        segment(range(month(7), month(9))),
        segment(range(month(8), month(10))),
        segment(range(month(10), month(11))),
    ];
    assert.deepEqual(evaluateCoverage(pieces, six, ['13'], '1', month(13)).byStatus, [
        { statusId: '13', ranges: [six], lastCheckedAtMs: month(13) },
    ]);
    const partial = { ...pieces[3], complete: false };
    const fragments = [...pieces.slice(0, 3), partial];
    assert.deepEqual(evaluateCoverage(fragments, six, ['13'], '1', month(13)).gaps, [
        { statusId: '13', ...range(month(10), month(11)), reason: 'partial' },
    ]);
    assert.equal(evaluateCoverage([...fragments, pieces[3]], six, ['13'], '1', month(13)).state, 'complete');

    const checkedAt = month(13) - 14 * 3_600_000;
    const morning = evaluateCoverage([segment(six, ['13'], checkedAt)], six, ['13'], '1', checkedAt);
    assert.equal(morning.state, 'as-of');
    assert.equal(morning.complete, false);
    assert.deepEqual(morning.uncheckedTail, range(checkedAt, month(13)));
    assert.deepEqual(morning.byStatus, [{ statusId: '13', ranges: [range(month(7), checkedAt)], lastCheckedAtMs: checkedAt }]);
    const later = evaluateCoverage([segment(six, ['13'], checkedAt)], six, ['13'], '1', checkedAt + 3_600_000);
    assert.deepEqual(later.gaps, [{ statusId: '13', ...range(checkedAt, checkedAt + 3_600_000), reason: 'unverified' }]);
    assert.equal(later.state, 'additional-data-required');
});

test('coverage reports only missing sections and is independent of working status choices', () => {
    const bound = range(month(7), month(13));
    const fragments = [
        segment(range(month(7), month(9)), ['13']),
        { ...segment(range(month(10), month(11)), ['13']), complete: false },
        segment(range(month(11), month(13)), ['13']),
    ];
    const catalog = buildCatalog({});
    const initial = resolveSettings(catalog, { completionIds: ['13'], cycleIds: ['12'] });
    const changed = resolveSettings(catalog, { completionIds: ['13'], cycleIds: ['14', '19'] });
    const before = evaluateCoverage(fragments, bound, initial.completionIds, '1', month(13));
    const after = evaluateCoverage(fragments, bound, changed.completionIds, '1', month(13));
    assert.deepEqual(after, before);
    assert.deepEqual(before.gaps, [
        { statusId: '13', ...range(month(9), month(10)), reason: 'unverified' },
        { statusId: '13', ...range(month(10), month(11)), reason: 'partial' },
    ]);
    assert.equal(evaluateCoverage([...fragments, segment(bound)], bound, changed.completionIds, '1', month(13)).state, 'complete');
});
