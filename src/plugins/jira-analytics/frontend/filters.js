import { resolveSampleFilters, visiblePercentiles } from '../settings.ts';
import { button, checkboxList, names, node } from './controls.js';
import { ranks } from './sample.js';

const defaults = { percentiles: true, priorities: true, types: true, cycle: false, completion: false, resolutions: false };

export function optionSelection(ids, optionCount, defaultIds, previous) {
    if (!ids.length || previous?.mode === 'explicit' && ids.length !== optionCount)
        return { mode: 'explicit', ids };
    const selected = new Set(ids);
    const baseline = new Set(defaultIds);
    return {
        mode: 'defaults',
        include: ids.filter(id => !baseline.has(id)),
        exclude: defaultIds.filter(id => !selected.has(id)),
    };
}

export function mountFilters(layout, tools, prefs, catalog, edit) {
    const aside = node('aside', '', 'analytics-filters');
    aside.id = 'jira-analytics-filters';
    aside.setAttribute('aria-label', 'Scatterplot filters');
    const toggle = button('Filters', () => {
        setOpen(aside.hidden);
        if (!aside.hidden && getComputedStyle(aside).position === 'absolute')
            aside.scrollIntoView({ block: 'nearest' });
    }, true);
    toggle.setAttribute('aria-controls', aside.id);
    tools.append(toggle);
    layout.append(aside);

    // Prior to 6.3, the server initialized panelOpen to false with no saved group states.
    const hasPanelPreference = prefs.panelOpen || Object.keys(prefs.groups).length > 0;
    let open = hasPanelPreference ? prefs.panelOpen : undefined;
    let groups = { ...defaults, ...prefs.groups };
    function update() {
        aside.hidden = !(open ?? layout.clientWidth >= 820);
        toggle.setAttribute('aria-expanded', String(!aside.hidden));
    }
    function setOpen(value) {
        open = value;
        update();
        edit({ panelOpen: open, groups });
    }
    function add(key, title, options, selected, change, exclusions = false) {
        const section = node('details');
        const summary = node('summary');
        const label = node('span', title);
        label.id = 'jira-analytics-filter-' + key;
        const count = node('span', '', 'filter-count');
        summary.append(label, count);
        const fieldset = node('fieldset');
        fieldset.setAttribute('aria-labelledby', label.id);
        fieldset.append(checkboxList(options, selected, change, count, { all: !exclusions, exclusions }));
        section.open = groups[key];
        section.ontoggle = () => {
            if (section.open === groups[key]) return;
            groups = { ...groups, [key]: section.open };
            open = !aside.hidden;
            edit({ panelOpen: open, groups });
        };
        section.append(summary, fieldset);
        aside.append(section);
        return fieldset;
    }

    const filters = resolveSampleFilters(catalog, prefs);
    const baseline = resolveSampleFilters(catalog, {});
    const types = catalog.types.filter(type => type.kind !== 'subtask-unknown').map(type =>
        type.kind === 'epic-unknown' ? { ...type, name: type.name + ' · Epic status unverified' } : type);
    const statuses = [...names(catalog.statuses)].map(([id, name]) => ({ id, name }));
    add('percentiles', 'Percentiles', ranks.map(rank => ({ id: rank, name: rank + '%', rank })),
        visiblePercentiles(prefs), ids => edit({ visiblePercentiles: ids }));
    add('priorities', 'Priorities', catalog.priorities, filters.priorityIds,
        ids => edit({ priorities: optionSelection(ids, catalog.priorities.length, baseline.priorityIds, prefs.priorities) }));
    add('types', 'Issue types', types, filters.typeIds, ids => edit({
        types: optionSelection(ids, types.length, baseline.typeIds, prefs.types),
    }));
    const cycle = add('cycle', 'Cycle time statuses', statuses, prefs.cycleIds, ids => edit({ cycleIds: ids }));
    const overlap = node('p', 'Completion time is excluded. Selected completion statuses never count toward cycle time.',
        'muted analytics-status-overlap');
    cycle.prepend(overlap);
    add('completion', 'Completion statuses', statuses, prefs.completionIds, ids => edit({ completionIds: ids }));
    add('resolutions', 'Excluded resolutions', [...catalog.resolutions, { id: null, name: 'No resolution' }],
        filters.excludedResolutionIds, ids => edit({ excludedResolutionIds: ids }), true);

    const observer = new ResizeObserver(update);
    observer.observe(layout);
    aside.onkeydown = event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
            toggle.focus();
        }
    };
    update();
    return {
        updateOverlap(value) { overlap.hidden = !value; },
        dispose() { observer.disconnect(); },
    };
}
