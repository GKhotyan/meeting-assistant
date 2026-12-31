import { mountScatterplot } from './scatterplot.js';
import { buildSample } from './sample.js';
import { mountFilters } from './filters.js';
import { durationInDays } from './geometry.js';
import { pointsRange } from './range.js';
import { resolveSampleFilters, visiblePercentiles } from '../settings.ts';
import { MAX_COMPLETION_STATUSES } from '../model.ts';
import { formatDuration } from '../cycle-time.ts';
import { node, button, field, names, periodFields, rangeFor, statusGroup } from './controls.js';

const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const timestamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const periodLabel = range => date.format(range.startMs) + ' – ' + date.format(range.endMs - 1);
const through = (range, asOf) => range.endMs === asOf
    ? date.format(range.startMs) + ' – ' + timestamp.format(asOf) : periodLabel(range);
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

function showKpis(target, { kpis, filteredOut }) {
    const metrics = node('dl', '', 'analytics-kpis');
    const completed = node('div', '', 'analytics-completed');
    completed.append(node('dt', 'Completed issues'), node('dd', String(kpis.completedIssues)));
    if (filteredOut) completed.append(node('small',
        filteredOut + (filteredOut === 1 ? ' issue filtered out' : ' issues filtered out'), 'muted'));
    metrics.append(completed);
    for (const [rank, name, ms] of [[50, 'Median', kpis.medianMs], [85, '85th percentile', kpis.p85Ms],
        [95, '95th percentile', kpis.p95Ms]]) {
        const metric = node('div');
        const value = node('dd', ms === null ? '—' : durationInDays(ms));
        metric.append(node('dt', name), value);
        if (ms !== null) {
            const exact = node('span', formatDuration(ms), 'analytics-exact-duration');
            exact.id = 'analytics-kpi-p' + rank;
            value.tabIndex = 0;
            value.setAttribute('aria-describedby', exact.id);
            value.addEventListener('keydown', event => {
                if (event.key === 'Escape') value.classList.add('duration-dismissed');
            });
            value.addEventListener('blur', () => value.classList.remove('duration-dismissed'));
            value.addEventListener('pointerenter', () => value.classList.remove('duration-dismissed'));
            metric.append(exact);
        }
        metrics.append(metric);
    }
    target.append(metrics);
}

function showSampleNotes(target, { kpis, smallSample, exclusions }, total, excluded, filtering) {
    const incomplete = excluded['incomplete-issue-history'] ?? 0;
    const other = Object.values(excluded).reduce((sum, n) => sum + n, 0) - incomplete;
    const issues = n => n + (n === 1 ? ' issue' : ' issues');
    const notes = [
        incomplete && issues(incomplete) + ' excluded due to incomplete history in the snapshot.',
        other && issues(other) + ' excluded for other reasons in the snapshot.',
        exclusions.unknownPriority && issues(exclusions.unknownPriority) + ' excluded due to unknown priority.',
        exclusions.unknownResolution && issues(exclusions.unknownResolution) + ' excluded due to unknown resolution.',
        exclusions.conflictingIssues && issues(exclusions.conflictingIssues) + ' excluded due to conflicting data.',
        smallSample && 'Small sample · Fewer than 20 issues',
    ].filter(Boolean);
    if (!kpis.completedIssues && (filtering || !(excluded['incomplete-issue-history'] && !total)))
        notes.push(filtering || total || excluded['no-time-in-selected-statuses']
            ? 'No issues match the selected filters.' : 'No completed issues.');
    if (notes.length) target.append(note(notes.join(' ')));
}

export function mountProject({ element, projectId, api, signal }) {
    const base = '/api/projects/' + encodeURIComponent(projectId) + '/plugins/jira-analytics/';
    const get = (path, params, abort = signal) => api(base + path + (params ? '?' + new URLSearchParams(params) : ''), 'GET', undefined, abort);
    const body = node('div', '', 'analytics-content');
    const feedback = node('div');
    feedback.setAttribute('role', 'status');
    element.className = 'jira-analytics';
    element.append(feedback, body);
    let timer, disposeConfigured, generation = 0;
    function reset() {
        disposeConfigured?.();
        disposeConfigured = undefined;
        clearTimeout(timer);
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

    async function readPoints(state, candidate, abort) {
        const points = [];
        const issuesWithInsights = new Set();
        let range = candidate, token = state.criteriaRevision, cursor, settings, excluded, effectiveRange, saved = false;
        do {
            const response = await get('points', { ...dates(range), snapshotRevision: state.snapshotRevision,
                criteriaRevision: token, ...(cursor && { cursor }) }, abort);
            abort.throwIfAborted();
            if (response.snapshotRevision !== state.snapshotRevision || ((cursor || saved) && token !== response.criteriaRevision))
                throw { status: 409 };
            if (response.status === 'no-working-statuses') return { saved, range };
            if (response.coverage.state === 'additional-data-required' && !saved && !cursor) {
                const { startMs, endMs, checkedAtMs } = state.coverage;
                if (Math.max(range.startMs, startMs) >= Math.min(range.endMs, endMs, checkedAtMs))
                    return { additionalData: true };
                saved = true;
                range = state.coverage;
                token = state.savedCriteriaRevision;
                continue;
            }
            if (!response.items) return { saved, range };
            if (!cursor) {
                token = response.criteriaRevision;
                settings = response.settings;
                excluded = response.excludedByReason;
                effectiveRange = response.coverage.effectiveRange;
            }
            for (const [issueId, completionMs, cycleMs, typeId, priorityId, resolutionId] of response.items)
                points.push({ issueId, completionMs, cycleMs, cycleDays: cycleMs / 86400000, typeId,
                    priorityId: priorityId === 'unknown' ? undefined : priorityId,
                    resolutionId: resolutionId === 'unknown' ? undefined : resolutionId });
            for (const id of response.issuesWithInsights ?? []) issuesWithInsights.add(id);
            cursor = response.nextCursor;
        } while (cursor || !settings);
        return { points, issuesWithInsights, range: effectiveRange ?? range,
            excluded, settings, saved,
            snapshot: { snapshotRevision: state.snapshotRevision, criteriaRevision: token } };
    }

    function configured(initial, catalog, partial) {
        let state = initial;
        const prefs = { ...state.prefs };
        const { statuses } = catalog;
        const labels = names(statuses);
        const priorities = new Map(catalog.priorities.map(({ id, color }) => [id, color]));
        const row = node('div', '', 'analytics-row');
        const header = node('div', '', 'analytics-project');
        const detail = note('');
        const summary = note('');
        const settings = node('div', '', 'analytics-settings');
        const warning = node('div', '', 'muted analytics-warning');
        const saveStatus = note('');
        saveStatus.setAttribute('aria-live', 'polite');
        const heading = node('div', '', 'scatter-heading');
        const displayed = node('span', '', 'muted');
        const calculation = node('details', '', 'analytics-calculation');
        calculation.hidden = true;
        const calculationInfo = node('dl', '', 'analytics-calculation-info');
        calculation.append(node('summary', 'Calculation details'), calculationInfo);
        const layout = node('div', '', 'analytics-plot-layout');
        const plot = node('div', '', 'analytics-plot');
        const output = node('div', '', 'analytics-results');
        const notices = node('div', '', 'analytics-notices');
        notices.setAttribute('aria-live', 'polite');
        output.setAttribute('aria-live', 'polite');
        layout.append(plot);
        const run = button(state.accessState === 'missing' ? 'Load Jira data' : 'Refresh');
        const configure = button('Settings', () => expand(settings.hidden), true);
        function expand(expanded) {
            settings.hidden = !expanded;
            configure.setAttribute('aria-expanded', String(expanded));
        }
        expand(!state.lastSuccess);
        const title = node('strong', state.lastSuccess ? [state.binding.key, state.binding.name].filter(Boolean).join(' · ')
            : projectLabel(state.binding));
        detail.textContent = state.lastSuccess ? 'Last updated ' + timestamp.format(state.lastSuccess.savedAtMs) : state.site;
        header.append(title, detail);
        row.append(header, ...periodFields(prefs.period, period => edit({ period })), run);
        const overlap = node('p', 'Completion time is excluded. Selected completion statuses never count toward cycle time.',
            'muted analytics-status-overlap');
        if (!state.lastSuccess && state.hasCatalog) {
            const groups = node('div', '', 'analytics-groups');
            const cycleGroup = statusGroup('Cycle time statuses', labels, prefs.cycleIds, ids => edit({ cycleIds: ids }));
            cycleGroup.append(overlap);
            groups.append(statusGroup('Completion statuses', labels, prefs.completionIds, ids => edit({ completionIds: ids })),
                cycleGroup);
            settings.append(groups);
        }
        if (partial) feedback.append(note('Some options may be missing.'));
        const insufficientStatuses = statuses.filter(status => status.source === 'jira' || status.source === 'observed').length < 2;
        const needsDirectory = !state.lastSuccess && (partial || !state.hasCatalog || insufficientStatuses);
        const reloadSettings = needsDirectory ? button('Load project settings', chooseProject, true) : undefined;
        function chooseProject() {
            reset();
            body.replaceChildren();
            discovery(state);
        }
        if (reloadSettings) settings.append(reloadSettings);
        else if (state.binding.source === 'analytics') settings.append(button('Choose project', chooseProject, true));
        if (settings.childElementCount) row.append(configure);
        const filters = state.lastSuccess && state.hasCatalog ? mountFilters(layout, row, prefs, catalog, edit) : undefined;
        if (filters) {
            row.classList.add('analytics-ready');
            heading.append(node('strong', 'Cycle Time Scatterplot'), displayed, saveStatus, calculation);
        } else row.append(saveStatus);
        body.append(row, settings, filters ? heading : summary, warning, notices, output, layout);

        const scope = new AbortController();
        const active = () => !scope.signal.aborted && !signal.aborted;
        function fitPlot() {
            const top = layout.getBoundingClientRect().top + window.scrollY;
            layout.style.setProperty('--analytics-available-height', Math.max(0, window.innerHeight - top - 20) + 'px');
        }
        const observer = new ResizeObserver(fitPlot);
        observer.observe(body);
        observer.observe(feedback);
        window.addEventListener('resize', fitPlot, { signal: scope.signal });
        fitPlot();
        const dirty = new Set();
        let write = Promise.resolve(), read, version = 0, debounce, cache, renderedKey, chart, review;
        window.addEventListener('plugins-changed', async () => {
            const result = cache?.result;
            if (!result?.issuesWithInsights?.size) return;
            try {
                const current = await get('state', undefined, scope.signal);
                if (!active() || cache?.result !== result || current.insightsEnabled) return;
                chart?.clearInsights();
                result.issuesWithInsights.clear();
            } catch { /* The existing chart retains its last verified data. */ }
        }, { signal: scope.signal });
        let range = rangeFor(prefs.period);
        const labelStatuses = ids => ids.map(id => labels.get(id) ?? 'ID ' + id).join(', ');
        const selectionKey = () => JSON.stringify([range.startMs, range.endMs,
            [...prefs.cycleIds].sort(), [...prefs.completionIds].sort()]);
        function emptyOutput() {
            chart?.dispose();
            chart = renderedKey = undefined;
            output.replaceChildren();
            notices.replaceChildren();
            displayed.textContent = '';
        }
        disposeConfigured = () => {
            scope.abort();
            read?.abort();
            clearTimeout(debounce);
            filters?.dispose();
            observer.disconnect();
            review?.remove();
            emptyOutput();
            cache = undefined;
        };

        function validity() {
            if (range.state !== 'valid' || range.startMs >= Date.now()) return 'Select a valid date range.';
            if (prefs.completionIds.length > MAX_COMPLETION_STATUSES)
                return 'Select at most ' + MAX_COMPLETION_STATUSES + ' completion statuses.';
            if (needsDirectory && insufficientStatuses)
                return 'At least two statuses are needed to select completion and separate cycle time statuses.';
            if (!prefs.completionIds.length) return 'Select at least one completion status.';
            if (!prefs.cycleIds.length) return 'Select at least one cycle time status.';
            if (!prefs.cycleIds.some(id => !prefs.completionIds.includes(id)))
                return 'No cycle time statuses selected for these completion statuses.';
            return '';
        }

        function calculationDetails(result) {
            const snapshot = state.coverage;
            if (!snapshot || !state.lastSuccess) return;
            calculationInfo.replaceChildren();
            calculation.hidden = false;
            const details = [
                ['Jira site', state.site], ['Jira project ID', state.binding.id],
                ...(range.state === 'valid' ? [['Requested range', periodLabel(range)]] : []),
                ['Snapshot coverage', through({ startMs: snapshot.startMs, endMs: Math.min(snapshot.endMs, snapshot.checkedAtMs) },
                    snapshot.checkedAtMs)],
                ...(timestamp.format(snapshot.checkedAtMs) === timestamp.format(state.lastSuccess.savedAtMs)
                    ? [] : [['As of', timestamp.format(snapshot.checkedAtMs)]]),
                ...(result?.saved && result.settings ? [['Saved completion statuses', labelStatuses(result.settings.completionIds)]] : []),
            ];
            if (result?.saved && result.settings) {
                const applied = result.settings.cycleIds.filter(id => !result.settings.completionIds.includes(id));
                const selected = prefs.cycleIds.filter(id => !prefs.completionIds.includes(id));
                if (applied.length !== selected.length || applied.some(id => !selected.includes(id)))
                    details.push(['Saved cycle time statuses', labelStatuses(applied)]);
            }
            for (const [label, value] of details) {
                const pair = node('div');
                pair.append(node('dt', label), node('dd', value));
                calculationInfo.append(pair);
            }
        }

        function display({ key, result }) {
            emptyOutput();
            renderedKey = key;
            const snapshot = state.coverage;
            const requested = range;
            calculationDetails(result);
            if (result.additionalData) {
                notices.append(error('Additional data required. Refresh to load the selected range and statuses.'));
                return;
            }
            const truncated = result.range.endMs < requested.endMs;
            if (result.saved) {
                const missing = prefs.completionIds.filter(id => !state.coverage.statusIds.includes(id));
                notices.append(error('Additional data required. Refresh to load the selected range and statuses.' +
                    (missing.length ? ' Missing completion statuses: ' + labelStatuses(missing) + '.' : '')));
            } else if (result.range.startMs > requested.startMs) {
                notices.append(note('Showing the verified part of the selected range. Refresh to load the full range.'));
            } else if (truncated) {
                if (prefs.period.preset === 'custom')
                    notices.append(note('Coverage ends within the selected custom range. Refresh to check for changes.'));
                else if (requested.endMs > snapshot.endMs ||
                    new Date(result.range.endMs).toDateString() !== new Date(requested.endMs - 1).toDateString())
                    notices.append(note('Refresh to include the latest changes.'));
            }
            if (!result.points) {
                if (!result.saved) output.append(note('No issues match the selected filters.'));
                return;
            }
            const effective = through(result.range, snapshot.checkedAtMs);
            displayed.textContent = (result.saved ? 'Showing saved data · ' : '') + effective;
            const selection = resolveSampleFilters(catalog, prefs);
            const sample = buildSample(result.points, result.range, selection, visiblePercentiles(prefs));
            const filtering = prefs.types !== undefined || prefs.priorities !== undefined || selection.excludedResolutionIds.length > 0;
            showKpis(output, sample);
            showSampleNotes(notices, sample, result.points.length, result.excluded, filtering);
            if (sample.points.length)
                chart = mountScatterplot(plot, sample, result.range, effective, priorities, {
                    get, projectId, state, snapshot: result.snapshot, labels, withInsights: result.issuesWithInsights,
                    onInvalid: () => open('Issue access or Analytics data changed. Showing the current selection.'),
                });
        }

        function edit(patch) {
            if (!active()) return;
            Object.assign(prefs, patch);
            const keys = Object.keys(patch);
            for (const key of keys) dirty.add(key);
            if (patch.period) range = rangeFor(prefs.period);
            if (cache?.key === selectionKey()) {
                if (keys.some(key => ['types', 'priorities', 'excludedResolutionIds'].includes(key))) display(cache);
                if (patch.visiblePercentiles) chart?.setVisible(visiblePercentiles(prefs));
            }
            schedule(250);
        }

        function schedule(delay, reviewRefresh = false) {
            const seq = ++version;
            const key = selectionKey();
            const invalid = validity();
            const validRange = range.state === 'valid' && range.startMs < Date.now();
            const stillCurrent = () => active() && version === seq;
            read?.abort();
            clearTimeout(debounce);
            run.disabled = true;
            run.onclick = null;
            review?.close();
            if (!filters) summary.textContent = '';
            warning.textContent = invalid;
            const hasOverlap = prefs.cycleIds.some(id => prefs.completionIds.includes(id));
            overlap.hidden = !hasOverlap;
            filters?.updateOverlap(hasOverlap);
            const tooManyStatuses = prefs.completionIds.length > MAX_COMPLETION_STATUSES;
            if (reloadSettings) reloadSettings.disabled = dirty.size > 0;
            saveStatus.textContent = dirty.size && !tooManyStatuses ? 'Saving preferences…' : '';
            if (invalid || cache?.key !== key) {
                emptyOutput();
                calculationDetails();
                if (!invalid && state.snapshotRevision) output.append(note('Calculating…'));
            } else if (renderedKey !== key) display(cache);

            // Writes share one revision chain. Point reads run separately and can be superseded.
            debounce = setTimeout(() => {
                write = write.then(async () => {
                    if (!stillCurrent() || tooManyStatuses) return;
                    if (dirty.size) {
                        const patch = {};
                        for (const field of dirty) {
                            if (field === 'period' && !validRange) continue;
                            patch[field] = prefs[field];
                            if (['completionIds', 'cycleIds'].includes(field) && JSON.stringify(patch[field]).length > 6000) {
                                const selected = new Set(patch[field]);
                                patch[field] = statuses.map(s => selected.has(s.id) ? '1' : '0').join('');
                            }
                        }
                        dirty.clear();
                        if (Object.keys(patch).length) {
                            const saved = await api(base + 'preferences', 'PUT', { expectedRevision: state.prefsRevision,
                                catalogRevision: state.catalogRevision, patch }, scope.signal);
                            state.prefsRevision = saved.prefsRevision;
                            if (!active()) return;
                            const updated = await get('state', undefined, scope.signal);
                            if (!active()) return;
                            if (updated.prefsRevision !== saved.prefsRevision || updated.catalogRevision !== state.catalogRevision ||
                                updated.bindingRevision !== state.bindingRevision || updated.attempt?.status === 'running')
                                throw { status: 409 };
                            if (updated.criteriaRevision !== state.criteriaRevision && cache?.key === selectionKey()) {
                                cache = undefined;
                                emptyOutput();
                            }
                            state = updated;
                        }
                    }
                    if (!stillCurrent()) return;
                    saveStatus.textContent = '';
                    if (reloadSettings) reloadSettings.disabled = false;
                    if (invalid) return;
                    read = new AbortController();
                    loadView(read.signal, stillCurrent, key, range, reviewRefresh).catch(e => {
                        if (!stillCurrent()) return;
                        if (e?.status === 409) open('Analytics settings or data changed. Showing the current selection.');
                        else failure(e);
                    });
                }).catch(e => {
                    if (!active()) return;
                    open(e?.status === 409 ? 'Preferences changed elsewhere. Showing the current selection.' :
                        'Could not confirm preference changes. Showing saved settings.');
                });
            }, delay);
        }

        async function loadView(abort, current, key, requested, reviewRefresh) {
            const selection = { action: 'sync', ...dates(requested), bindingRevision: state.bindingRevision,
                prefsRevision: state.prefsRevision, catalogRevision: state.catalogRevision };
            const form = await get('form', selection, abort);
            if (!current()) return;
            const { site, project } = form.destination;
            const load = state.accessState === 'missing';
            const reviewed = periodLabel(form.range) + ' · Completion statuses: ' + labelStatuses(form.completionIds);
            if (!state.lastSuccess) {
                title.textContent = projectLabel(project);
                detail.textContent = site;
                summary.textContent = reviewed;
            }
            function showReview() {
                review = node('dialog', '', 'analytics-refresh-review');
                const dialog = review;
                const heading = node('h2', 'Review Jira refresh');
                heading.id = 'analytics-review-title';
                dialog.setAttribute('aria-labelledby', heading.id);
                const controls = node('div', '', 'analytics-review-actions');
                const cancel = button('Cancel', () => dialog.close(), true);
                cancel.autofocus = true;
                controls.append(cancel, button('Refresh Jira data', () => {
                    if (current()) start(selection, form, 'refresh');
                }));
                dialog.append(heading, node('strong', projectLabel(project)), note(site), note(reviewed), controls);
                dialog.addEventListener('close', () => {
                    dialog.remove();
                    if (review === dialog) review = undefined;
                }, { once: true });
                body.append(dialog);
                dialog.showModal();
            }
            run.onclick = () => {
                if (load) return start(selection, form, 'load');
                const latest = rangeFor(prefs.period);
                if (latest.startMs !== requested.startMs || latest.endMs !== requested.endMs) {
                    range = latest;
                    schedule(0, true);
                } else showReview();
            };
            run.disabled = false;
            if (reviewRefresh) showReview();
            if (!state.snapshotRevision || cache?.key === key) return;
            const result = await readPoints(state, pointsRange(requested, prefs.period.preset, state.coverage, prefs.completionIds), abort);
            if (!current()) return;
            cache = { key, result };
            display(cache);
        }

        schedule(0);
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
            if (attempt?.warningCode === 'metadata-write-failed')
                feedback.append(note('Jira data was saved. Some local refresh details could not be updated.'));
            if (state.verifiedProject) return confirm(state);
            if (state.needsConfirmation || !state.prefs?.initialized) return discovery(state);
            if (state.lastSuccess) {
                if (state.restrictedIssues) feedback.append(note(state.restrictedIssues + ' issues hidden by access restrictions.'));
            } else if (state.accessState === 'missing') feedback.append(note('Initial synchronization required.'));
            else if (state.accessState === 'restricted') {
                if (!attempt?.errorCode) feedback.append(error('Insufficient permissions.'));
            } else feedback.append(error('Local data requires refresh.'));
            const catalog = { statuses: [], priorities: [], types: [], resolutions: [] };
            let partial = false;
            if (state.hasCatalog) for (const group of state.lastSuccess ? Object.keys(catalog) : ['statuses']) {
                let cursor;
                do {
                    const page = await get('catalog', { revision: state.catalogRevision, group, ...(cursor && { cursor }) });
                    if (!live(seq)) return;
                    if (page.revision !== state.catalogRevision) throw Error();
                    catalog[group].push(...page.items);
                    partial ||= page.partial;
                    cursor = page.nextCursor;
                } while (cursor);
            }
            configured(state, catalog, partial);
        } catch (e) { if (live(seq)) failure(e); }
    }
    open();
    return () => reset();
}
