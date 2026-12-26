import { formatDuration } from '../cycle-time.ts';
import { button, node } from './controls.js';

export function priorityDot(color) {
    const dot = node('span', '', 'issue-priority');
    dot.style.backgroundColor = color ?? 'var(--muted)';
    dot.setAttribute('aria-hidden', 'true');
    return dot;
}

export const issueMeta = issue => [issue.type?.name, issue.priority?.name ?? 'No priority'].filter(Boolean).join(' · ');
export const statusLabel = (labels, id) => labels.get(id) ?? 'ID ' + id;

export function issueCard(issue, labels, color) {
    const content = node('div', '', 'issue-card-content');
    const key = node('div', '', 'issue-key');
    key.append(priorityDot(color), node('strong', issue.key));
    content.append(node('strong', formatDuration(issue.totalMs), 'issue-total'), key,
        node('p', issue.summary, 'issue-summary'), node('div', issueMeta(issue), 'muted'));
    const times = node('ul', '', 'issue-card-times');
    const largest = issue.byStatus.reduce((max, entry) => Math.max(max, entry.durationMs), -1);
    for (const { statusId, durationMs } of issue.byStatus) {
        const row = node('li');
        row.append(node('span', statusLabel(labels, statusId)),
            node('span', formatDuration(durationMs), 'issue-duration' + (durationMs === largest ? ' issue-longest' : '')));
        times.append(row);
    }
    content.append(times);
    return content;
}

export function pager(index, count, turn, label) {
    const nav = node('div', '', 'issue-pager');
    const previous = button('‹', () => turn(-1), true);
    const next = button('›', () => turn(1), true);
    previous.setAttribute('aria-label', 'Previous ' + label);
    next.setAttribute('aria-label', 'Next ' + label);
    const position = node('span', (index + 1) + ' of ' + count);
    position.setAttribute('aria-live', 'polite');
    nav.append(previous, position, next);
    return nav;
}

// Use CSS pixel coordinates, matching getBoundingClientRect rather than Canvas backing pixels.
export function issuePosition(anchor, size, viewport, filter) {
    const { x, y, clearance } = anchor;
    const { width, height } = size;
    const inset = 8;
    const clamp = (value, limit, length) => Math.max(inset, Math.min(value, limit - length - inset));
    const left = clamp(x - width / 2, viewport.width, width);
    const top = clamp(y - height / 3, viewport.height, height);
    const candidates = [
        { left: x + clearance, top }, { left: x - clearance - width, top },
        { left, top: y - clearance - height }, { left, top: y + clearance },
    ];
    const fits = p => p.left >= inset && p.top >= inset &&
        p.left + width <= viewport.width - inset && p.top + height <= viewport.height - inset;
    const crossesFilters = p => filter && p.left < filter.right && p.left + width > filter.left &&
        p.top < filter.bottom && p.top + height > filter.top;
    const position = candidates.find(p => fits(p) && !crossesFilters(p)) ?? candidates.find(fits);
    if (position) return position;
    // On short screens the popup may need to scroll to fit above or below the marker.
    const above = y > viewport.height / 2;
    const maxHeight = Math.max(0, (above ? y : viewport.height - y) - clearance - inset);
    return { left, top: above ? y - clearance - maxHeight : y + clearance, maxHeight };
}
