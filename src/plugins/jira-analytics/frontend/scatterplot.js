import { node } from './controls.js';
import { ranks } from './sample.js';
import { dayLabel, geometry, hitIndex, percentileLabels } from './geometry.js';
import { mountIssueSelection } from './issue-selection.js';

function segment(ctx, x, y, endX, endY) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(endX, endY);
    ctx.stroke();
}

function drawAxes(ctx, g, theme) {
    ctx.font = theme.axisFont;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = theme.muted;
    ctx.strokeStyle = theme.grid;
    ctx.lineWidth = 1;
    ctx.textAlign = 'center';
    for (const tick of g.xTicks) {
        segment(ctx, tick.gridX, g.top, tick.gridX, g.bottom + 5);
        ctx.fillText(tick.text, tick.x, g.bottom + 20);
    }
    ctx.textAlign = 'right';
    for (const tick of g.yTicks) {
        segment(ctx, g.left, tick.y, g.right, tick.y);
        ctx.fillText(tick.text, g.left - 10, tick.y);
    }
    ctx.strokeStyle = theme.axis;
    segment(ctx, g.left, g.top, g.left, g.bottom);
    segment(ctx, g.left, g.bottom, g.right, g.bottom);
}

function drawLabels(ctx, g, labels, theme) {
    ctx.textAlign = 'left';
    ctx.font = theme.labelFont;
    for (const { y, labelY, lines, ranks } of labels) {
        ctx.fillStyle = ctx.strokeStyle = theme.colors.get(ranks.at(-1));
        ctx.setLineDash([5, 4]);
        ctx.globalAlpha = .8;
        ctx.lineWidth = 1.25;
        segment(ctx, g.left, y, g.right, y);
        ctx.setLineDash([]);
        if (Math.abs(labelY - y) > 1) {
            ctx.globalAlpha = .55;
            ctx.lineWidth = 1;
            segment(ctx, g.right, y, g.right + 13, labelY);
        }
        ctx.globalAlpha = 1;
        lines.forEach((text, i) => ctx.fillText(text, g.right + 18, labelY + (i - (lines.length - 1) / 2) * 15));
    }
}

function drawPoints(ctx, g, priorities, theme, hover, withInsights) {
    for (const point of g.points) {
        const hasInsights = withInsights.has(point.issueId);
        ctx.beginPath();
        ctx.arc(point.x, point.y, g.radius, 0, Math.PI * 2);
        ctx.fillStyle = priorities.get(point.priorityId) ?? theme.muted;
        ctx.globalAlpha = .88;
        ctx.fill();
        ctx.strokeStyle = theme.ink;
        ctx.lineWidth = hasInsights ? 1.8 : .9;
        ctx.globalAlpha = hasInsights ? 1 : .27;
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (hover) {
        ctx.beginPath();
        ctx.arc(hover.x, hover.y, g.radius + 3, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = theme.ink;
        ctx.stroke();
    }
}

function chartTheme(canvas) {
    const style = getComputedStyle(canvas);
    const token = name => style.getPropertyValue('--' + name).trim();
    const font = (canvas.clientWidth < 500 ? '11px ' : '13px ') + style.fontFamily;
    return {
        muted: token('muted'), grid: token('line'), axis: token('control-border'), ink: token('ink'),
        axisFont: font, labelFont: '600 ' + font,
        colors: new Map(ranks.map(rank => [rank, token('p' + rank)])),
    };
}

export function mountScatterplot(target, sample, range, period, priorities, issues) {
    const canvas = node('canvas');
    const ctx = canvas.getContext('2d');
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    let visible = sample.lines.map(line => line.rank);
    const { withInsights } = issues;
    const legend = node('div', 'Darker outline · Meeting Insights', 'muted');
    target.append(canvas, legend);

    const events = new AbortController();
    const options = { signal: events.signal };
    let frame, model, theme, labels, hit, hover, drawnHover, scale, points;
    const ordered = [...sample.points].sort((a, b) => a.completionMs - b.completionMs || a.issueId.localeCompare(b.issueId));
    function clearInsights() {
        if (!withInsights.size) return;
        withInsights.clear();
        updateLabels();
    }
    const selection = mountIssueSelection(canvas, {
        count: ordered.length,
        pointAt: index => ordered[index],
        hasInsights: point => withInsights.has(point.issueId),
        clearInsights,
        highlight(point) {
            const next = point && points?.get(point.issueId);
            if (next === hover) return;
            hover = next;
            schedule();
        },
        hits(event) {
            const rect = canvas.getBoundingClientRect();
            return hit?.(event.clientX - rect.left, event.clientY - rect.top) ?? [];
        },
        anchor(point) {
            const marker = point && points?.get(point.issueId);
            if (!marker) return;
            const rect = canvas.getBoundingClientRect();
            return { x: rect.left + marker.x, y: rect.top + marker.y, clearance: model.radius + 10 };
        },
    }, { ...issues, color: point => priorities.get(point.priorityId) });
    function schedule() {
        if (frame || events.signal.aborted) return;
        frame = requestAnimationFrame(() => {
            frame = undefined;
            const width = canvas.clientWidth, height = canvas.clientHeight;
            if (!width || !height) return;
            const ratio = Math.min(devicePixelRatio, 3, Math.sqrt(8_000_000 / (width * height)));
            if (!model || width !== model.width || height !== model.height || scale !== ratio) {
                scale = ratio;
                canvas.width = Math.round(width * scale);
                canvas.height = Math.round(height * scale);
                ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
                theme = chartTheme(canvas);
                const measure = text => {
                    ctx.font = theme.labelFont;
                    return ctx.measureText(text).width;
                };
                model = { width, height, ...geometry(sample, range, width, height, measure) };
                hit = hitIndex(model.points, Math.max(9, model.radius + 4));
                points = new Map(model.points.map(point => [point.issueId, point]));
                hover = hover && points.get(hover.issueId);
                labels = undefined;
                selection.position();
            }
            if (labels && hover === drawnHover) return;
            drawnHover = hover;
            labels ??= percentileLabels(model, sample.percentiles, visible);
            ctx.clearRect(0, 0, width, height);
            drawAxes(ctx, model, theme);
            drawLabels(ctx, model, labels, theme);
            drawPoints(ctx, model, priorities, theme, hover, withInsights);
        });
    }

    function updateLabels() {
        const values = sample.sortedCycleMs;
        const withInsightsCount = sample.points.filter(point => withInsights.has(point.issueId)).length;
        legend.hidden = withInsightsCount === 0;
        canvas.setAttribute('aria-label', [
            'Cycle Time Scatterplot by completion date, ' + period, values.length + ' completed issues',
            'Cycle time from ' + dayLabel(values[0]) + ' to ' + dayLabel(values.at(-1)),
            ...(withInsightsCount ? [withInsightsCount + ' with Meeting Insights'] : []),
            ...visible.map(rank => 'P' + rank + ' · ' + dayLabel(sample.percentiles[rank])),
        ].join('. '));
        labels = undefined;
        schedule();
    }

    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    window.addEventListener('resize', schedule, options);
    function watchResolution() {
        const query = matchMedia('(resolution: ' + devicePixelRatio + 'dppx)');
        query.addEventListener('change', watchResolution, { ...options, once: true });
        schedule();
    }
    watchResolution();
    updateLabels();
    return {
        clearInsights,
        setVisible(selection) {
            visible = ranks.filter(rank => selection.includes(rank));
            updateLabels();
        },
        dispose() {
            selection.dispose();
            events.abort();
            observer.disconnect();
            cancelAnimationFrame(frame);
            canvas.width = canvas.height = 0;
            canvas.removeAttribute('aria-label');
            canvas.remove();
            legend.remove();
            model = hit = hover = drawnHover = labels = points = sample = undefined;
        },
    };
}
