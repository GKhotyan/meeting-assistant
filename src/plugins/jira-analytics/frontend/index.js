import { buildSample } from './sample.js';
import { formatDuration } from '../cycle-time.ts';
import { node, button, field, names, periodFields, rangeFor, statusGroup } from './controls.js';

const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const timestamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const periodLabel = range => date.format(range.startMs) + ' – ' + date.format(range.endMs - 1);
const projectLabel = p => [p.key, p.name, p.id && 'ID ' + p.id].filter(Boolean).join(' · ');
const dates = range => ({ start: new Date(range.startMs).toISOString(), end: new Date(range.endMs).toISOString() });
const note = text => node('div', text, 'muted');
const error = text => node('div', text, 'error');
const errors = {
    access: 'Insufficient permissions.', network: 'Jira is temporarily unavailable.',
    'rate-limited': 'Jira is temporarily unavailable.', cancelled: 'Synchronization interrupted.',
    'too-large': 'Select a shorter date range.', 'no-space': 'Not enough disk space.',
    'write-failed': 'Could not save local data.', 'durability-uncertain': 'Could not verify the saved data.',
    stale: 'Settings changed. Review the current selection.', budget: 'Select a shorter date range.',
};

function showKpis(target, points, range, settings, excluded) {
    const { kpis, smallSample } = buildSample(points, range, settings.filters, settings.visiblePercentiles);
    const metrics = node('dl');
    const duration = ms => ms === null ? '—' : formatDuration(ms);
    for (const [name, value] of [['Completed issues', String(kpis.completedIssues)], ['Median', duration(kpis.medianMs)],
        ['85th percentile', duration(kpis.p85Ms)], ['95th percentile', duration(kpis.p95Ms)]]) {
        const metric = node('div');
        metric.append(node('dt', name), node('dd', value));
        metrics.append(metric);
    }
    target.append(metrics);
    const count = Object.values(excluded).reduce((sum, n) => sum + n, 0) + points.length - kpis.completedIssues;
    if (count) target.append(note(count + ' issues excluded' +
        (excluded['incomplete-issue-history'] ? ' · ' + excluded['incomplete-issue-history'] + ' with incomplete history' : '')));
    if (smallSample) target.append(note('Small sample · Fewer than 20 issues'));
    if (!kpis.completedIssues && !(excluded['incomplete-issue-history'] && !points.length))
        target.append(note(points.length || excluded['no-time-in-selected-statuses']
            ? 'No issues match the selected filters.' : 'No completed issues.'));
}

export function mountProject({ element, projectId, api, signal }) {
    const base = '/api/projects/' + encodeURIComponent(projectId) + '/plugins/jira-analytics/';
    const get = (path, params, abort) => api(base + path + (params ? '?' + new URLSearchParams(params) : ''), 'GET', undefined, abort);
    const body = node('div', '', 'analytics-content');
    const feedback = node('div');
    feedback.setAttribute('role', 'status');
    element.className = 'jira-analytics';
    element.append(feedback, body);
    let timer, pending, generation = 0;
    function reset() {
        clearTimeout(timer);
        pending?.abort();
        return ++generation;
    }
    const live = seq => !signal.aborted && seq === generation;
    function failure(e) {
        reset();
        body.replaceChildren(button('Reload Analytics', () => open(), true));
        feedback.replaceChildren(error(e?.status === 409 ? 'Data or settings changed. Reload Analytics and review your selection.'
            : 'Could not read local data. Check your connection and try again.'));
    }
    function progress(job) {
        const seq = reset();
        const text = job.phase || (job.action === 'discover' ? 'Loading project settings' : 'Synchronization in progress');
        const count = job.total !== undefined ? ' · ' + job.processed + ' of ' + job.total + ' issues' :
            job.scanned ? ' · ' + job.scanned + ' issues' : '';
        const retry = job.retryAt ? ' · Retrying at ' + timestamp.format(job.retryAt) : '';
        const destination = job.destination;
        feedback.replaceChildren();
        const status = node('div', '', 'analytics-row');
        const info = node('div', '', 'analytics-project');
        if (destination) {
            info.append(node('strong', projectLabel(destination.project)), note(destination.site +
                (job.range ? ' · ' + periodLabel(job.range) : '')));
        }
        const action = button(job.action === 'discover' ? 'Load project settings' :
            job.action === 'refresh' ? 'Refresh' : 'Load Jira data');
        action.disabled = true;
        status.append(info, action);
        body.replaceChildren(status);
        feedback.append(node('strong', text + count + retry));
        timer = setTimeout(async () => {
            try {
                const next = await get('progress', { runId: job.runId });
                if (!live(seq)) return;
                if (next.status === 'running') progress(next);
                else open();
            } catch (e) { if (live(seq)) open('Check the latest synchronization status.'); }
        }, 1250);
    }
    async function start(selection, form, action = selection.action) {
        const seq = reset();
        body.replaceChildren();
        feedback.textContent = selection.action === 'discover' ? 'Loading project settings…' : 'Synchronization in progress…';
        try {
            const job = await api(base + selection.action, 'POST', { ...selection, formVersion: form.formVersion });
            if (live(seq)) progress({ ...job, action, destination: form.destination, range: form.range });
        } catch (e) {
            if (!live(seq)) return;
            // A lost response can mean the server already accepted the operation.
            if (e.status === 409) failure(e);
            else open('Request not confirmed. Check the latest status before trying again.');
        }
    }

    function discovery(state) {
        const previous = state.binding;
        const linked = state.linkedProject;
        const row = node('div', '', 'analytics-row');
        const destination = note('');
        const key = node('input');
        key.maxLength = 128;
        key.autocomplete = 'off';
        const choose = node('select');
        const conflict = linked && previous && linked.id !== previous.id;
        if (conflict) {
            choose.add(new Option('Jira Cloud · ' + projectLabel(linked), 'linked'));
            choose.add(new Option('Analytics · ' + projectLabel(previous), 'previous'));
            row.append(field('Choose a project', choose));
        } else if (!linked) {
            if (!previous) body.append(note('Jira project is not selected.'));
            key.value = previous?.key ?? '';
            row.append(field('Jira project key', key));
        }
        const load = button('Load project settings');
        row.append(load);
        const title = node('strong', linked ? projectLabel(linked) : state.site);
        body.append(title, destination, row);
        async function preview() {
            const seq = reset();
            load.disabled = true;
            load.onclick = null;
            title.textContent = linked ? projectLabel(choose.value === 'previous' ? previous : linked) : state.site;
            destination.textContent = linked ? state.site : '';
            const selection = { action: 'discover' };
            if (!linked || choose.value === 'previous') {
                selection.key = linked ? previous.key : key.value.trim().toUpperCase();
                if (!selection.key || !/^[A-Z][A-Z0-9_]{0,127}$/.test(selection.key)) return;
            }
            try {
                const form = await get('form', selection);
                if (!live(seq)) return;
                const p = form.destination.project;
                const expected = choose.value === 'previous' ? previous : linked;
                if (state.site !== form.destination.site || expected && (expected.id !== p.id || expected.key !== p.key))
                    throw { status: 409 };
                title.textContent = expected ? projectLabel({ ...expected, ...p }) : form.destination.site;
                destination.textContent = expected ? form.destination.site : 'Jira project · ' + p.key;
                load.disabled = false;
                load.onclick = () => start(selection, form);
            } catch (e) { if (live(seq)) failure(e); }
        }
        choose.onchange = key.oninput = preview;
        preview();
    }

    function confirm(state) {
        const use = button('Use this project', async () => {
            use.disabled = true;
            const seq = reset();
            try {
                await api(base + 'binding', 'PUT', { draftRevision: state.draftRevision,
                    expectedBindingRevision: state.bindingRevision, confirmedProjectId: state.verifiedProject.id });
                if (live(seq)) open();
            } catch (e) { if (live(seq)) failure(e); }
        });
        body.append(node('strong', projectLabel(state.verifiedProject)), note(state.site), use);
        if (!state.linkedProject || state.binding && state.binding.id !== state.linkedProject.id) body.append(button('Change project', () => {
            body.replaceChildren();
            discovery(state);
        }, true));
    }

    async function results(state, requested, target, labels, seq, abort) {
        const points = [];
        let range = requested, token = state.criteriaRevision, cursor, settings, excluded, saved = false;
        do {
            const response = await get('points', { ...dates(range), snapshotRevision: state.snapshotRevision,
                criteriaRevision: token, ...(cursor && { cursor }) }, abort);
            if (!live(seq)) return;
            if (response.snapshotRevision !== state.snapshotRevision || ((cursor || saved) && token !== response.criteriaRevision))
                throw Error();
            if (response.status === 'no-working-statuses') {
                target.append(note('No cycle time statuses selected for these completion statuses.'));
                return;
            }
            if (response.coverage.state === 'additional-data-required' && !saved && !cursor) {
                saved = true;
                range = state.coverage;
                token = state.savedCriteriaRevision;
                target.replaceChildren(error('Additional data required. Refresh to load the selected range and statuses.'),
                    note('Showing saved data · ' + periodLabel(range) + ' · Completion: ' +
                        range.statusIds.map(id => labels.get(id) ?? id).join(', ')));
                continue;
            }
            if (!response.items) {
                target.append(note('No issues match the selected filters.'));
                return;
            }
            if (!cursor) {
                token = response.criteriaRevision;
                settings = response.settings;
                excluded = response.excludedByReason;
                if (!saved) target.replaceChildren();
            }
            for (const [issueId, completionMs, cycleMs, typeId, priorityId, resolutionId] of response.items)
                points.push({ issueId, completionMs, cycleMs, cycleDays: cycleMs / 86400000, typeId,
                    priorityId: priorityId === 'unknown' ? undefined : priorityId,
                    resolutionId: resolutionId === 'unknown' ? undefined : resolutionId });
            cursor = response.nextCursor;
        } while (cursor || !settings);
        showKpis(target, points, range, settings, excluded);
    }

    function configured(initial, statuses, partial) {
        let state = initial;
        const prefs = { ...state.prefs };
        const labels = names(statuses);
        const row = node('div', '', 'analytics-row');
        const header = node('div', '', 'analytics-project');
        const detail = note('');
        const summary = note('');
        const settings = node('div', '', 'analytics-settings');
        const groups = node('div', '', 'analytics-groups');
        const warning = note('');
        const output = node('div', '', 'analytics-results');
        output.setAttribute('aria-live', 'polite');
        const run = button(state.accessState === 'missing' ? 'Load Jira data' : 'Refresh');
        const configure = button('Settings', () => expand(settings.hidden), true);
        function expand(expanded) {
            settings.hidden = !expanded;
            configure.setAttribute('aria-expanded', String(expanded));
        }
        expand(!state.lastSuccess);
        const title = node('strong');
        header.append(title, detail);
        row.append(header, ...periodFields(prefs.period, value => edit('period', value)), run, configure);
        groups.append(statusGroup('Completion statuses', labels, prefs.completionIds, ids => edit('completionIds', ids)),
            statusGroup('Cycle time statuses', labels, prefs.cycleIds, ids => edit('cycleIds', ids)));
        if (state.hasCatalog) settings.append(groups);
        if (partial) feedback.append(note('Some options may be missing.'));
        if (!state.hasCatalog || !statuses.length || state.binding.source === 'analytics')
            settings.append(button('Choose project', () => { body.replaceChildren(); discovery(state); }, true));
        body.append(row, summary, settings, warning, output);
        const dirty = new Set();
        let saving = Promise.resolve();
        function edit(key, value) {
            prefs[key] = value;
            dirty.add(key);
            refresh(180);
        }
        function refresh(delay) {
            const seq = reset();
            run.disabled = true;
            run.onclick = null;
            output.replaceChildren();
            title.textContent = projectLabel(state.binding);
            detail.textContent = state.site + (state.lastSuccess ? ' · Last updated ' + timestamp.format(state.lastSuccess.savedAtMs) : '');
            const range = rangeFor(prefs.period);
            const valid = range.state === 'valid' && range.startMs < Date.now();
            const completion = new Set(prefs.completionIds);
            const missing = !completion.size ? 'No completion statuses selected.' :
                !prefs.cycleIds.some(id => !completion.has(id)) ? 'No cycle time statuses selected.' : '';
            summary.textContent = valid ? periodLabel(range) + ' · Completion: ' +
                [...completion].map(id => labels.get(id) ?? 'ID ' + id).join(', ') : '';
            warning.textContent = !valid ? 'Select a valid date range.' : missing ||
                (prefs.cycleIds.some(id => completion.has(id)) ? 'Completion time is excluded.' : '');
            if (!valid) return;
            timer = setTimeout(() => {
                saving = saving.then(async () => {
                    if (!live(seq)) return;
                    if (dirty.size) {
                        const patch = {};
                        for (const key of dirty) {
                            patch[key] = prefs[key];
                            if (key !== 'period' && JSON.stringify(patch[key]).length > 6000) {
                                const selected = new Set(patch[key]);
                                patch[key] = statuses.map(s => selected.has(s.id) ? '1' : '0').join('');
                            }
                        }
                        dirty.clear();
                        const saved = await api(base + 'preferences', 'PUT', { expectedRevision: state.prefsRevision,
                            catalogRevision: state.catalogRevision, patch });
                        state.prefsRevision = saved.prefsRevision;
                        if (!live(seq)) return;
                        const updated = await get('state');
                        if (!live(seq)) return;
                        if (updated.prefsRevision !== saved.prefsRevision || updated.catalogRevision !== state.catalogRevision)
                            throw { status: 409 };
                        state = updated;
                    }
                    if (missing || !live(seq)) return;
                    const selection = { action: 'sync', ...dates(range), bindingRevision: state.bindingRevision,
                        prefsRevision: state.prefsRevision, catalogRevision: state.catalogRevision };
                    const form = await get('form', selection);
                    if (!live(seq)) return;
                    title.textContent = projectLabel(form.destination.project);
                    detail.textContent = form.destination.site + (state.lastSuccess ?
                        ' · Last updated ' + timestamp.format(state.lastSuccess.savedAtMs) : '');
                    summary.textContent = periodLabel(form.range) + ' · Completion: ' +
                        form.completionIds.map(id => labels.get(id) ?? 'ID ' + id).join(', ');
                    run.onclick = () => start(selection, form, state.accessState === 'missing' ? 'load' : 'refresh');
                    run.disabled = false;
                    if (state.snapshotRevision) {
                        if (range.endMs > state.coverage.checkedAtMs)
                            summary.textContent += ' · As of ' + timestamp.format(state.coverage.checkedAtMs);
                        pending = new AbortController();
                        output.append(note('Calculating…'));
                        await results(state, range, output, labels, seq, pending.signal);
                    }
                }).catch(e => { if (live(seq)) failure(e); });
            }, delay);
        }
        refresh(0);
    }

    async function open(message) {
        const seq = reset();
        body.replaceChildren();
        feedback.textContent = 'Loading Analytics…';
        try {
            const state = await get('state');
            if (!live(seq)) return;
            feedback.replaceChildren();
            if (!state.configured || ['invalid-link','site-mismatch'].includes(state.linkState)) {
                const link = node('a', 'Settings → Plugins → Jira Cloud');
                link.href = '#settings/jira';
                body.append(note(!state.configured ? 'Jira connection is not configured.' :
                    'Check the Jira site and project link.'), link);
                return;
            }
            const attempt = state.attempt;
            if (attempt?.status === 'running') return progress(attempt);
            if (message) feedback.append(note(message));
            if (attempt && attempt.status !== 'succeeded') {
                const code = attempt.errorCode ?? attempt.error;
                feedback.append(error(['interrupted','cancelled'].includes(attempt.status) ? 'Synchronization interrupted.' :
                    errors[code] ?? 'Synchronization failed. Try again.'));
                if (attempt.retryAt) feedback.append(note('Retry after ' + timestamp.format(attempt.retryAt)));
            }
            if (state.verifiedProject) return confirm(state);
            if (state.needsConfirmation || !state.prefs?.initialized) return discovery(state);
            if (state.lastSuccess) {
                if (state.restrictedIssues) feedback.append(note(state.restrictedIssues + ' issues hidden by access restrictions.'));
            } else if (state.accessState === 'missing') feedback.append(note('Initial synchronization required.'));
            else if (state.accessState === 'restricted') {
                if (!attempt?.errorCode) feedback.append(error('Insufficient permissions.'));
            } else feedback.append(error('Local data requires refresh.'));
            const statuses = [];
            let cursor, partial;
            if (state.hasCatalog) do {
                const page = await get('catalog', { revision: state.catalogRevision, ...(cursor && { cursor }) });
                if (!live(seq)) return;
                if (page.revision !== state.catalogRevision) throw Error();
                statuses.push(...page.items);
                partial = page.partial;
                cursor = page.nextCursor;
            } while (cursor);
            configured(state, statuses, partial);
        } catch (e) { if (live(seq)) failure(e); }
    }
    open();
    return reset;
}
