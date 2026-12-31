import { formatDuration } from '../cycle-time.ts';
import { button, node } from './controls.js';
import { issueCard, issuePosition, pager, priorityDot } from './issue-card.js';
import { showIssueDrawer } from './issue-drawer.js';

const hoverDelay = 150;
const exitDelay = 240;
const groupPageSize = 8;
const cacheLimit = 40;

export function mountIssueSelection(canvas, plot, { get, projectId, snapshot, state, labels, color, onInvalid }) {
    const target = canvas.parentElement;
    const popup = node('div', '', 'issue-popup');
    popup.setAttribute('popover', 'manual');
    popup.setAttribute('aria-live', 'off');
    const announcement = node('div', '', 'issue-announcement');
    announcement.setAttribute('role', 'status');
    const instructions = node('span', 'Use Left and Right to select an issue, and Enter to open details.', 'issue-announcement');
    instructions.id = 'analytics-chart-instructions';
    canvas.setAttribute('aria-describedby', instructions.id);
    canvas.setAttribute('aria-haspopup', 'dialog');
    canvas.after(instructions, popup, announcement);

    const events = new AbortController();
    const options = { signal: events.signal };
    // This cache belongs to one mounted sample, project and verified binding.
    const cache = new Map();
    const namespace = JSON.stringify([projectId, state.site, state.bindingRevision, snapshot.snapshotRevision, snapshot.criteriaRevision]);
    let hoverTimer, exitTimer, loadingTimer, accessTimer, request, drawer, checking;
    let mode, hits = [], index = 0, selected, keyboard, inPopup = false;

    const alive = signal => !events.signal.aborted && !signal.aborted;
    function invalidate() {
        if (events.signal.aborted) return;
        dispose();
        onInvalid();
    }
    function checkAccess(signal) {
        return get('state', undefined, signal).then(current => {
            signal.throwIfAborted();
            if (!current.insightsEnabled) {
                drawer?.hideInsights();
                plot.clearInsights();
            }
            if (current.accessState !== 'available' || current.site !== state.site ||
                current.bindingRevision !== state.bindingRevision || current.catalogRevision !== state.catalogRevision ||
                current.snapshotRevision !== snapshot.snapshotRevision || current.criteriaRevision !== state.criteriaRevision)
                throw { status: 409 };
        });
    }
    function watchAccess() {
        if (accessTimer || checking || !mode) return;
        accessTimer = setTimeout(async () => {
            accessTimer = undefined;
            checking = new AbortController();
            const check = checking;
            try { await checkAccess(check.signal); }
            catch { if (alive(check.signal)) invalidate(); }
            finally {
                if (checking === check) {
                    checking = undefined;
                    watchAccess();
                }
            }
        }, 2500);
    }
    async function load(point, view, signal, cursor) {
        const key = namespace + '/' + point.issueId;
        try {
            if (view === 'card' && cache.has(key)) {
                const card = cache.get(key);
                await checkAccess(signal);
                signal.throwIfAborted();
                cache.delete(key);
                cache.set(key, card);
                return card;
            }
            const result = await get('issue', { ...snapshot, issueId: point.issueId, view, ...(cursor && { cursor }) }, signal);
            signal.throwIfAborted();
            if (result.issueId !== point.issueId || result.snapshotRevision !== snapshot.snapshotRevision ||
                result.criteriaRevision !== snapshot.criteriaRevision) throw { status: 409 };
            if (view === 'card') {
                cache.set(key, result);
                if (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
            }
            return result;
        } catch (error) {
            if (alive(signal) && [401, 403, 404, 409].includes(error?.status)) invalidate();
            throw error;
        }
    }

    function cancelRequest() {
        request?.abort();
        clearTimeout(loadingTimer);
    }
    function close(restoreFocus = false) {
        clearTimeout(hoverTimer);
        clearTimeout(exitTimer);
        clearTimeout(accessTimer);
        accessTimer = undefined;
        checking?.abort();
        checking = undefined;
        cancelRequest();
        drawer?.dispose();
        drawer = undefined;
        mode = undefined;
        hits = [];
        inPopup = false;
        if (popup.matches(':popover-open')) popup.hidePopover();
        popup.replaceChildren();
        announcement.textContent = '';
        plot.highlight();
        if (restoreFocus) canvas.focus({ preventScroll: true });
    }
    function dispose() {
        events.abort();
        close();
        cache.clear();
        popup.remove();
        instructions.remove();
        announcement.remove();
    }
    function position() {
        if (!popup.matches(':popover-open')) return;
        const point = plot.anchor(hits[index]);
        if (!point) return;
        const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
        if (point.y < 0 || point.y > viewport.height || point.x < 0 || point.x > viewport.width)
            return close(mode === 'group');
        const sidebar = target.parentElement.querySelector('.analytics-filters:not([hidden])');
        const scroll = popup.scrollTop;
        popup.style.maxHeight = '';
        const rect = popup.getBoundingClientRect();
        const placement = issuePosition(point, rect, viewport, sidebar?.getBoundingClientRect());
        popup.style.left = placement.left + 'px';
        popup.style.top = placement.top + 'px';
        if (placement.maxHeight !== undefined) popup.style.maxHeight = placement.maxHeight + 'px';
        popup.scrollTop = scroll;
    }
    function reveal() {
        if (!popup.matches(':popover-open')) popup.showPopover();
        position();
        watchAccess();
    }
    function showCard() {
        cancelRequest();
        const point = hits[index];
        const contents = popup.querySelector('.issue-popup-body');
        const fetch = request = new AbortController();
        const { signal } = fetch;
        plot.highlight(point);
        const height = contents.getBoundingClientRect().height;
        contents.replaceChildren();
        if (height) contents.style.minHeight = height + 'px';
        if (hits.length > 1) popup.querySelector('.issue-pager span').textContent = (index + 1) + ' of ' + hits.length;
        loadingTimer = setTimeout(() => {
            contents.textContent = 'Loading issue…';
            reveal();
        }, 220);
        load(point, 'card', signal).then(issue => {
            if (!alive(signal)) return;
            contents.replaceChildren(issueCard(issue, labels, color(point)));
            contents.style.minHeight = '';
            if (keyboard) announcement.textContent = issue.key + ' · ' + issue.summary + ' · ' + formatDuration(issue.totalMs) +
                (plot.hasInsights(point) ? ' · Meeting Insights available' : '');
            reveal();
        }).catch(() => {
            if (!alive(signal)) return;
            contents.textContent = 'Could not load issue card.';
            contents.style.minHeight = '';
            reveal();
        }).finally(() => {
            if (request === fetch) clearTimeout(loadingTimer);
        });
    }
    function hover(points, viaKeyboard = false) {
        close();
        mode = 'hover';
        hits = points;
        index = 0;
        keyboard = viaKeyboard;
        plot.highlight(hits[0]);
        popup.className = 'issue-popup';
        popup.removeAttribute('role');
        popup.removeAttribute('aria-label');
        popup.append(node('div', '', 'issue-popup-body'));
        if (hits.length > 1) popup.append(pager(index, hits.length, direction => {
            index = (index + direction + hits.length) % hits.length;
            showCard();
        }, 'issue'));
        if (keyboard) {
            announcement.textContent = 'Issue ' + (selected + 1) + ' of ' + plot.count;
            showCard();
        } else hoverTimer = setTimeout(showCard, hoverDelay);
    }
    function openDrawer(point) {
        close();
        mode = 'drawer';
        const loadInsights = (insightsRevision, signal, cursor) => get('meeting-insights',
            { ...snapshot, issueId: point.issueId, insightsRevision, ...(cursor && { cursor }) }, signal);
        drawer = showIssueDrawer(target, point, { site: state.site, labels, color, load, loadInsights, onClose: () => close(true) });
        watchAccess();
    }
    function chooseGroup(points) {
        close();
        mode = 'group';
        hits = points;
        index = 0;
        plot.highlight(points[0]);
        popup.className = 'issue-popup issue-group-popup';
        popup.setAttribute('role', 'dialog');
        popup.setAttribute('aria-label', 'Choose an issue');
        const header = node('div', '', 'issue-group-heading');
        const dismiss = button('×', () => close(true), true);
        dismiss.setAttribute('aria-label', 'Close issue list');
        header.append(node('strong', 'Choose an issue'), node('span', hits.length + ' issues', 'muted'), dismiss);
        const list = node('div', '', 'issue-group-list');
        const count = Math.ceil(hits.length / groupPageSize);
        let page = 0;
        popup.append(header, list);
        if (count > 1) popup.append(pager(page, count, direction => {
            page = (page + direction + count) % count;
            showPage();
        }, 'page'));

        async function showPage() {
            cancelRequest();
            const { signal } = request = new AbortController();
            if (count > 1) popup.querySelector('.issue-pager span').textContent = (page + 1) + ' of ' + count;
            list.replaceChildren();
            const start = page * groupPageSize;
            const rows = hits.slice(start, start + groupPageSize).map(point => {
                const row = button('', () => openDrawer(point), true);
                const key = node('strong', 'Issue');
                const description = node('span', '', 'issue-group-summary');
                const heading = node('span', '', 'issue-group-row');
                heading.append(priorityDot(color(point)), key, node('span', formatDuration(point.cycleMs), 'issue-duration'));
                row.append(heading, description);
                row.disabled = true;
                list.append(row);
                return { point, row, key, description };
            });
            reveal();
            for (const { point, row, key, description } of rows) {
                try {
                    const card = await load(point, 'card', signal);
                    if (!alive(signal)) return;
                    key.textContent = card.key;
                    description.textContent = card.summary;
                    row.disabled = false;
                } catch {
                    if (!alive(signal)) return;
                    key.textContent = 'Issue unavailable';
                    row.disabled = false;
                }
                position();
            }
        }
        showPage();
        dismiss.focus({ preventScroll: true });
    }

    function leave() {
        if (mode !== 'hover' || keyboard || inPopup) return;
        if (!popup.matches(':popover-open')) return close();
        clearTimeout(exitTimer);
        exitTimer = setTimeout(() => close(), exitDelay);
    }
    canvas.addEventListener('pointermove', event => {
        if (event.pointerType === 'touch' || mode === 'group' || mode === 'drawer') return;
        const points = plot.hits(event);
        if (!points.length) return leave();
        clearTimeout(exitTimer);
        if (mode === 'hover' && !keyboard && points.length === hits.length &&
            points.every((point, i) => point.issueId === hits[i].issueId)) return;
        hover(points);
    }, options);
    canvas.addEventListener('pointerleave', leave, options);
    canvas.addEventListener('pointercancel', leave, options);
    canvas.addEventListener('click', event => {
        const points = plot.hits(event);
        if (points.length === 1) openDrawer(points[0]);
        if (points.length > 1) chooseGroup(points);
    }, options);
    canvas.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const next = selected === undefined ? (step > 0 ? 0 : plot.count - 1) :
                Math.max(0, Math.min(plot.count - 1, selected + step));
            if (next === selected && mode === 'hover' && keyboard) return;
            selected = next;
            hover([plot.pointAt(selected)], true);
        } else if (event.key === 'Enter' && keyboard && mode === 'hover') {
            event.preventDefault();
            openDrawer(plot.pointAt(selected));
        }
    }, options);
    canvas.addEventListener('focusout', event => {
        if (keyboard && mode === 'hover' && !popup.contains(event.relatedTarget)) close();
    }, options);
    popup.addEventListener('pointerenter', () => {
        inPopup = true;
        clearTimeout(exitTimer);
    }, options);
    popup.addEventListener('pointerleave', () => { inPopup = false; leave(); }, options);
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || mode !== 'hover' && mode !== 'group') return;
        const focused = canvas === document.activeElement || popup.contains(document.activeElement);
        if (focused) event.preventDefault();
        close(focused);
    }, options);
    document.addEventListener('pointerdown', event => {
        if (mode === 'group' && !popup.contains(event.target) && event.target !== canvas) close();
        if (mode === 'group' && event.target === canvas && !plot.hits(event).length) close();
    }, options);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            close();
            cache.clear();
        }
    }, options);
    window.addEventListener('scroll', event => {
        if (event.target === document || event.target.contains?.(canvas)) position();
    }, { ...options, capture: true });
    window.addEventListener('resize', position, options);
    return { position, dispose };
}
