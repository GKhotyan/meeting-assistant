const day = 86_400_000;

function roundedDays(ms) {
    const days = ms / day;
    if (days > 0 && days < .01) return '<0.01';
    return Number(days.toFixed(days >= 10 ? 1 : 2));
}

export function dayLabel(ms) {
    return roundedDays(ms) + ' d';
}

export function durationInDays(ms) {
    const days = roundedDays(ms);
    return days + (days === 1 ? ' day' : ' days');
}

function durationAxis(max, height) {
    const target = (max || 1) / Math.max(4, Math.round(height / 58));
    const unit = 10 ** Math.floor(Math.log10(target));
    const step = [1, 2, 5, 10].map(n => unit * n).find(n => n >= target * .8);
    const count = Math.floor((max || 1) / step) + 1;
    return Array.from({ length: count + 1 }, (_, i) => {
        const days = Number((i * step).toPrecision(10));
        return { days, text: String(days) };
    });
}

function timeAxis({ startMs, endMs }, left, right, x, measure) {
    const hours = endMs - startMs <= 25 * 3600000;
    const years = new Date(startMs).getFullYear() !== new Date(endMs - 1).getFullYear();
    const format = new Intl.DateTimeFormat('en-GB', hours ? { hour: '2-digit', minute: '2-digit' } :
        { day: '2-digit', month: 'short', ...(years && { year: 'numeric' }) });
    const room = right - left;
    const slots = Math.max(2, Math.floor(room / (hours ? 82 : 135)));
    const target = (endMs - startMs) / (hours ? 3600000 : day) / slots;
    const step = (hours ? [1, 2, 3, 4, 6, 12] : [1, 2, 3, 5, 7, 14, 21, 28, 42, 56, 84])
        .find(n => n >= target * .85) ?? Math.ceil(target);
    const ticks = [];
    let edge = 2;
    const tick = new Date(startMs);
    while (+tick < endMs) {
        const text = format.format(tick);
        const half = measure(text) / 2;
        const center = Math.max(half + 2, x(+tick));
        if (center - half >= edge && center + half <= right + 26) {
            ticks.push({ x: center, gridX: x(+tick), text });
            edge = center + half + 12;
        }
        if (hours) tick.setHours(tick.getHours() + step);
        else tick.setDate(tick.getDate() + step);
    }
    return ticks;
}

function groups(percentiles, ranks, measure, limit) {
    const byValue = new Map();
    for (const rank of ranks) {
        const ms = percentiles[rank];
        if (ms === undefined) continue;
        if (!byValue.has(ms)) byValue.set(ms, []);
        byValue.get(ms).push(rank);
    }
    return [...byValue].sort(([a], [b]) => b - a).map(([cycleMs, ranks]) => {
        const lines = [];
        let line = '';
        for (const rank of ranks) {
            const next = line ? line + ' / P' + rank : 'P' + rank;
            if (measure(next) > limit) {
                lines.push(line);
                line = 'P' + rank;
            } else line = next;
        }
        const value = dayLabel(cycleMs);
        const full = line + ' · ' + value;
        if (measure(full) <= limit) lines.push(full);
        else lines.push(line, value);
        return { ranks, cycleMs, lines, height: lines.length * 15 };
    });
}

export function geometry(sample, range, width, height, measure) {
    const { points, percentiles, sortedCycleMs } = sample;
    const density = Math.max(1, points.length / 100);
    const radius = Math.max(2, 7 * Math.min(1, (width / 800) ** .42) / density ** .32);
    const top = 16, bottom = height - 31;
    const yTicks = durationAxis(sortedCycleMs.at(-1) / day, bottom - top);
    const ceiling = yTicks.at(-1).days;
    const y = ms => bottom - (ms / day) / ceiling * (bottom - top);
    yTicks.at(-1).text += width < 500 ? ' d' : ' days';
    const left = Math.max(32, ...yTicks.map(t => measure(t.text) + 12));
    // Reserve the same gutter for every subset, including when all lines are hidden.
    const limit = width < 500 ? 86 : 155;
    const all = groups(percentiles, Object.keys(percentiles).map(Number), measure, limit);
    const gutter = Math.max(70, ...all.flatMap(g => g.lines.map(measure)));
    const right = Math.max(left + 1, width - gutter - 22);
    const x = ms => left + (ms - range.startMs) / (range.endMs - range.startMs) * (right - left);
    return {
        left, right, top, bottom, radius, measure, limit: gutter, y,
        points: points.map(({ issueId, priorityId, completionMs, cycleMs }) =>
            ({ issueId, priorityId, completionMs, cycleMs, x: x(completionMs), y: y(cycleMs) })),
        xTicks: timeAxis(range, left, right, x, measure),
        yTicks: yTicks.map(tick => ({ ...tick, y: y(tick.days * day) })),
    };
}

export function percentileLabels(g, percentiles, ranks) {
    const labels = groups(percentiles, ranks, g.measure, g.limit);
    let edge = 2;
    for (const label of labels) {
        label.y = g.y(label.cycleMs);
        label.labelY = Math.max(label.y, edge + label.height / 2);
        edge = label.labelY + label.height / 2 + 4;
    }
    // Back up from the baseline when several low ranks are within one line height.
    edge = g.bottom + 9;
    for (let i = labels.length - 1; i >= 0; i--) {
        const label = labels[i];
        label.labelY = Math.min(label.labelY, edge - label.height / 2);
        edge = label.labelY - label.height / 2 - 4;
    }
    return labels;
}

export function hitIndex(points, size) {
    const cells = new Map();
    const cell = v => Math.floor(v / size);
    for (const point of points) {
        const key = cell(point.x) + ',' + cell(point.y);
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(point);
    }
    return (x, y) => {
        const hits = [];
        for (let i = cell(x) - 1; i <= cell(x) + 1; i++) {
            for (let j = cell(y) - 1; j <= cell(y) + 1; j++) {
                for (const point of cells.get(i + ',' + j) ?? []) {
                    const distance = Math.hypot(point.x - x, point.y - y);
                    if (distance <= size) hits.push({ point, distance });
                }
            }
        }
        return hits.sort((a, b) => a.distance - b.distance || a.point.completionMs - b.point.completionMs ||
            a.point.issueId.localeCompare(b.point.issueId)).map(hit => hit.point);
    };
}
