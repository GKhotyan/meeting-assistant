import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSample } from '../../src/plugins/jira-analytics/frontend/sample.js';
import { dayLabel, durationInDays, geometry, hitIndex, percentileLabels } from '../../src/plugins/jira-analytics/frontend/geometry.js';
import { issuePosition } from '../../src/plugins/jira-analytics/frontend/issue-card.js';
import { jiraIssueLink, statusShare } from '../../src/plugins/jira-analytics/frontend/issue-drawer.js';

const day = 86400000;
const startMs = +new Date(2026, 11, 28);
const range = { startMs, endMs: startMs + 7 * day };
const ranks = [30, 50, 70, 85, 95, 98] as const;
const measure = (s: string) => s.length * 7;

test('KPI day labels use the same precision as chart labels and retain positive sub-day values', () => {
    for (const [days, label] of [[0, '0 days'], [0.001, '<0.01 days'], [.25, '0.25 days'], [1, '1 day'],
        [4.5, '4.5 days'], [11.92, '11.9 days'], [12, '12 days']] as const) {
        assert.equal(durationInDays(days * day), label);
        assert.equal(dayLabel(days * day), label.replace(/ days?$/, ' d'));
    }
});

function sample(days: number[]) {
    return buildSample(days.map((value, i) => ({
        issueId: String(i + 1), completionMs: startMs + i / days.length * 7 * day,
        cycleMs: value * day, cycleDays: value, typeId: '1', priorityId: null,
    })), range, { typeIds: ['1'], priorityIds: [null], excludedResolutionIds: [], includeUnknownPriority: true }, ranks);
}

test('continuous axes preserve empty intervals, fractional days, zero and the last millisecond', () => {
    const data = sample([0, .25, 50]);
    data.points[1].completionMs = startMs + day / 2;
    data.points[2].completionMs = range.endMs - 1;
    const g = geometry(data, range, 960, 400, measure);
    const [a, b, c] = g.points;
    assert.equal(a.x, g.left);
    assert.equal(a.y, g.bottom);
    assert.ok(Math.abs((b.x - a.x) / (g.right - a.x) - 1/14) < 1e-10);
    assert.ok(c.x < g.right && c.x > g.right - .001);
    assert.ok(Math.abs((a.y - b.y) / (a.y - c.y) - .005) < 1e-10);
    assert.deepEqual(g.yTicks.map(t => t.days), [0, 10, 20, 30, 40, 50, 60]);
    for (const p of g.points) assert.ok(p.x >= g.radius && p.y >= g.radius && p.y <= 400 - g.radius);
});

test('zero, tiny positive durations and outliers have distinct, finite tick labels', () => {
    for (const days of [[0], [1 / day], [0, 0.0005], [0.2, 0.75], [0, 1, 20000]]) {
        const g = geometry(sample(days), range, 275, 270, measure);
        assert.ok(g.yTicks.length > 1);
        assert.equal(new Set(g.yTicks.map(t => t.text)).size, g.yTicks.length);
        for (const p of [...g.points, ...g.yTicks]) assert.ok(Number.isFinite(p.y) && p.y > 0 && p.y < 270);
        assert.ok(g.right > g.left);
    }
    assert.deepEqual([0, 1 / day, .08, 1.25, 16.4].map(d => dayLabel(d * day)),
        ['0 d', '<0.01 d', '0.08 d', '1.25 d', '16.4 d']);
});

test('local time labels fit on resize for a single day through multiple years', () => {
    for (const days of [1, 7, 30, 92, 182, 365, 950]) {
        for (const width of [280, 540, 1050]) {
            const g = geometry(sample([1]), { startMs, endMs: startMs + days * day }, width, 310, measure);
            assert.ok(g.xTicks.length);
            if (days === 1) assert.match(g.xTicks[0].text, /:/);
            else assert.match(g.xTicks[0].text, /202[67]/);
            let edge = 0;
            for (const { x, text } of g.xTicks) {
                assert.ok(x - measure(text) / 2 >= edge);
                edge = x + measure(text) / 2;
                assert.ok(edge < width);
            }
        }
    }
});

test('nearest rank ties share a label, toggling never moves issues or changes KPI', () => {
    const data = sample([.25, 1, 2, 9]);
    const g = geometry(data, range, 820, 360, measure);
    const before = structuredClone({ points: g.points, kpis: data.kpis });
    const labels = percentileLabels(g, data.percentiles, ranks);
    assert.deepEqual(labels.map(l => [l.ranks, l.cycleMs / day]), [[[85,95,98],9], [[70],2], [[30,50],1]]);
    assert.deepEqual(labels.map(l => l.y), g.points.slice(1).reverse().map(p => p.y));
    assert.deepEqual(percentileLabels(g, data.percentiles, []), []);
    assert.deepEqual(percentileLabels(g, data.percentiles, [50,85]).map(l => l.ranks), [[85],[50]]);
    assert.deepEqual({ points: g.points, kpis: data.kpis }, before);
    const single = sample([0]);
    assert.deepEqual(percentileLabels(geometry(single, range, 280, 260, measure), single.percentiles, ranks)[0].ranks, ranks);
});

test('label separation preserves exact line heights even when formatted values agree', () => {
    for (const offset of [0, day]) {
        const data = sample([0, 1, 2, 3, 4, 5].map(n => (offset + n) / day));
        const values = Object.fromEntries(ranks.map((rank, i) => [rank, offset + i]));
        if (!offset) data.points.push({ ...data.points[0], cycleMs: day, cycleDays: 1 });
        const g = geometry(data, range, 280, 240, measure);
        const labels = percentileLabels(g, values, ranks);
        assert.equal(labels.length, 6);
        let edge = 0;
        for (const label of labels) {
            assert.ok(label.labelY - label.height / 2 >= edge);
            edge = label.labelY + label.height / 2;
            assert.ok(edge <= 240);
            assert.equal(label.y, g.points[values[label.ranks[0]] - offset].y);
        }
    }
});

test('hit index checks adjacent cells and circle, then distance, timestamp and ID', () => {
    const p = (issueId: string, x: number, completionMs: number) => ({ issueId, x, y: 10, completionMs });
    const hit = hitIndex([p('4', 9, 2), p('2', 9, 1), p('1', 9, 1), p('3', 11, 3), p('5', 21, 0)], 10);
    assert.deepEqual(hit(11, 11).map(m => m.issueId), ['3','1','2','4']);
    assert.deepEqual(hit(11, 21), []);
});

test('resize updates hit coordinates and density controls point size', () => {
    const data = sample([1, 2]);
    const big = geometry(data, range, 1024, 460, measure);
    const small = geometry(data, range, 300, 290, measure);
    const dense = geometry(sample(Array(4000).fill(1)), range, 1024, 460, measure);
    assert.ok(big.radius > small.radius && small.radius > dense.radius);
    const hit = hitIndex(small.points, 9);
    assert.equal(hit(small.points[1].x, small.points[1].y)[0].issueId, '2');
    assert.deepEqual(hit(big.points[1].x, big.points[1].y), []);
});

test('hiding some tied ranks cannot extend the text beyond the reserved gutter', () => {
    for (const width of [280, 900]) {
        for (const count of [1, 2, 3, 4, 5, 6]) {
            const data = sample([.0001, .0001, .0001, .0001, .0001, .0001, 1, 2]);
            const g = geometry(data, range, width, 300, measure);
            for (const label of percentileLabels(g, data.percentiles, ranks.slice(0, count))) {
                for (const text of label.lines) assert.ok(g.right + 18 + measure(text) <= width);
            }
        }
    }
});

test('issue popups fit all corners, clear the marker and avoid the filters when there is room', () => {
    const viewport = { width: 1280, height: 800 };
    const size = { width: 328, height: 480 };
    for (const [x, y] of [[10, 10], [1260, 10], [10, 790], [1260, 790]]) {
        const { left, top } = issuePosition({ x, y, clearance: 18 }, size, viewport);
        assert.ok(left >= 8 && top >= 8 && left + size.width <= 1272 && top + size.height <= 792);
        assert.ok(x < left || x > left + size.width);
    }
    const sidebar = { left: 970, right: 1280, top: 250, bottom: 800 };
    const position = issuePosition({ x: 800, y: 450, clearance: 18 }, size, viewport, sidebar);
    assert.ok(position.left + size.width < 800);
    const narrow = issuePosition({ x: 190, y: 200, clearance: 18 }, size, { width: 390, height: 400 });
    assert.equal(narrow.maxHeight, 174);
    assert.equal(narrow.top, 218);
});

test('status shares use exact milliseconds and cover zero and sub-tenth-percent visits', () => {
    assert.deepEqual(statusShare(0, 0), { ratio: 0, label: '0.0%' });
    assert.deepEqual(statusShare(1, 2000), { ratio: .0005, label: '<0.1%' });
    assert.deepEqual(statusShare(1, 1000), { ratio: .001, label: '0.1%' });
    assert.equal(statusShare(30_384 * 60_000, 4_276_620_000).label, '42.6%');
});

test('issue links use a verified Jira Cloud origin and a single canonical issue key', () => {
    assert.equal(jiraIssueLink('https://fixture.atlassian.net', 'EX-900'), 'https://fixture.atlassian.net/browse/EX-900');
    for (const site of ['javascript:alert(1)', 'https://atlassian.net.evil.test', 'https://x.atlassian.net@evil.test',
        'https://x.atlassian.net/browse', 'https://x.atlassian.net:444']) assert.equal(jiraIssueLink(site, 'EX-900'), undefined);
    assert.equal(jiraIssueLink('https://fixture.atlassian.net', '../EX-900'), undefined);
});
