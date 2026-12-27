import { formatDuration } from '../cycle-time.ts';
import { button, node } from './controls.js';
import { issueMeta, priorityDot, statusLabel } from './issue-card.js';

const timestamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const clockTime = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short' });
const timestampWithZone = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset',
});
const reasons = {
    'status-not-selected': 'Not selected',
    'completion-status': 'Completion status',
    'after-completion': 'After completion',
};

export function statusShare(durationMs, totalMs) {
    const ratio = totalMs > 0 ? durationMs / totalMs : 0;
    return {
        ratio,
        label: ratio > 0 && ratio < .001 ? '<0.1%' : (ratio * 100).toFixed(1) + '%',
    };
}

export function jiraIssueLink(site, key) {
    try {
        const origin = new URL(site);
        if (origin.protocol !== 'https:' || origin.origin !== site || origin.port ||
            !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/.test(origin.hostname) ||
            !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key)) return;
        return new URL('/browse/' + encodeURIComponent(key), origin).href;
    } catch { return; }
}

function issueFacts(issue) {
    const facts = node('dl', '', 'issue-facts');
    for (const [label, value] of [
        ['Created', timestamp.format(issue.createdMs)],
        ['Work started', timestamp.format(issue.firstWorkMs)],
        ['Completed', timestamp.format(issue.completedMs)],
        ['Cycle time', formatDuration(issue.totalMs)],
        ['Reopens', String(issue.reopenCount)],
    ]) {
        const pair = node('div');
        pair.append(node('dt', label), node('dd', value, label === 'Cycle time' ? 'issue-longest' : ''));
        facts.append(pair);
    }
    return facts;
}

function timeByStatus(issue, labels) {
    const section = node('section', '', 'issue-section');
    const list = node('ul', '', 'issue-bars');
    for (const { statusId, durationMs } of [...issue.byStatus].sort((a, b) => b.durationMs - a.durationMs)) {
        const row = node('li');
        const text = node('div', '', 'issue-bar-label');
        const label = statusLabel(labels, statusId);
        const { ratio, label: share } = statusShare(durationMs, issue.totalMs);
        text.append(node('span', label), node('span', formatDuration(durationMs) + ' · ' + share, 'issue-duration'));
        const bar = node('progress');
        bar.max = 1;
        bar.value = ratio;
        bar.setAttribute('aria-label', label + ' · ' + share);
        row.append(text, bar);
        list.append(row);
    }
    section.append(node('h3', 'Time by status'), list);
    return section;
}

function historyRow(interval, labels) {
    const row = node('li', '', interval.included ? 'issue-included' : 'issue-excluded');
    const period = node('div', '', 'issue-history-dates');
    const start = new Date(interval.startMs);
    const end = new Date(interval.endMs);
    const differentOffsets = start.getTimezoneOffset() !== end.getTimezoneOffset();
    const full = differentOffsets ? timestampWithZone : timestamp;
    const endFormat = !differentOffsets && start.toDateString() === end.toDateString() ? clockTime : full;
    for (const [instant, format] of [[start, full], [end, endFormat]]) {
        const time = node('time', format.format(instant));
        time.dateTime = instant.toISOString();
        time.title = time.dateTime;
        if (instant === end) period.append(node('span', '→'));
        period.append(time);
    }
    const label = node('div', '', 'issue-history-label');
    const status = node('strong');
    if (interval.included) {
        const marker = node('span', '✓', 'issue-history-marker');
        marker.setAttribute('aria-hidden', 'true');
        status.append(marker, node('span', 'Included in cycle time. ', 'issue-announcement'));
    }
    status.append(document.createTextNode(statusLabel(labels, interval.statusId)));
    label.append(status, node('span', formatDuration(interval.endMs - interval.startMs), 'issue-duration'));
    const meta = node('div', '', 'issue-history-meta');
    meta.append(period);
    const reason = [!interval.included && 'Excluded', reasons[interval.reason], interval.current && 'Current at snapshot']
        .filter(Boolean).join(' · ');
    if (reason) meta.append(node('span', reason, 'issue-history-status'));
    row.append(label, meta);
    return row;
}

export function showIssueDrawer(target, point, { site, labels, color, load, onClose }) {
    const dialog = node('dialog', '', 'analytics-issue-drawer');
    const title = node('h2', 'Issue details');
    title.id = 'analytics-issue-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const heading = node('div', '', 'drawer-heading');
    const close = button('×', () => dialog.close(), true);
    close.setAttribute('aria-label', 'Close issue details');
    close.autofocus = true;
    heading.append(title, close);
    const content = node('div', '', 'issue-drawer-content');
    dialog.append(heading, content);
    target.append(dialog);
    const request = new AbortController();
    const { signal } = request;
    let loading, disposed = false;

    function dispose() {
        if (disposed) return;
        disposed = true;
        request.abort();
        clearTimeout(loading);
        if (dialog.open) dialog.close();
        dialog.replaceChildren();
        dialog.remove();
    }
    dialog.addEventListener('close', () => {
        if (disposed) return;
        dispose();
        onClose();
    }, { signal });
    dialog.addEventListener('click', event => {
        if (event.target === dialog && event.clientX < dialog.getBoundingClientRect().left) dialog.close();
    }, { signal });

    function render(issue) {
        const key = node('span', issue.key);
        const href = jiraIssueLink(site, issue.key);
        title.replaceChildren(priorityDot(color(point)), key);
        if (href) {
            const link = node('a', issue.key);
            link.href = href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            key.replaceWith(link);
        }
        const history = node('section', '', 'issue-section');
        const visits = node('ol', '', 'issue-history');
        const more = button('Load more history', async () => {
            more.disabled = true;
            message.textContent = '';
            try {
                const next = await load(point, 'detail', signal, cursor);
                if (signal.aborted) return;
                append(next);
                visits.children[previousCount]?.focus();
            } catch {
                if (!signal.aborted) message.textContent = 'Could not load more history.';
            } finally { more.disabled = false; }
        }, true);
        const message = node('div', '', 'muted');
        message.setAttribute('role', 'status');
        history.append(node('h3', 'Status history'), node('p', '✓ Included in cycle time', 'issue-history-legend'),
            visits, more, message);
        let cursor, previousCount;
        function append(page) {
            previousCount = visits.children.length;
            for (const interval of page.intervals) {
                const row = historyRow(interval, labels);
                row.tabIndex = -1;
                visits.append(row);
            }
            cursor = page.nextCursor;
            more.hidden = !cursor;
        }
        append(issue);
        content.replaceChildren(node('p', issue.summary, 'issue-summary'), node('div', issueMeta(issue), 'muted'),
            issueFacts(issue), timeByStatus(issue, labels), history);
    }

    dialog.showModal();
    close.focus();
    loading = setTimeout(() => { content.textContent = 'Loading issue…'; }, 220);
    load(point, 'detail', signal).then(issue => {
        if (!signal.aborted) render(issue);
    }).catch(() => {
        if (!signal.aborted) content.textContent = 'Could not load issue details.';
    }).finally(() => clearTimeout(loading));
    return dispose;
}
