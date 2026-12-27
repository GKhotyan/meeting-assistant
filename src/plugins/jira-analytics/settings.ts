import type { JiraCatalog } from './catalog';
import type { AnalyticsPreferences, OptionSelection, ResolvedSettings } from './model';

function selected<T>(options: readonly T[], defaultIds: readonly T[], selection?: OptionSelection<T>) {
    if (!selection) return [...defaultIds];
    const included = new Set(selection.mode === 'explicit' ? selection.ids : [...defaultIds, ...(selection.include ?? [])]);
    const excluded = new Set(selection.mode === 'defaults' ? selection.exclude : []);
    return options.filter(id => included.has(id) && !excluded.has(id));
}

export function resolveSettings(catalog: JiraCatalog, preferences: AnalyticsPreferences = {}): ResolvedSettings {
    const availableStatuses = catalog.statuses.filter(status => status.source === 'jira' || status.source === 'observed');
    const lastVerified = catalog.verifiedStatusOrder?.at(-1);
    const done = availableStatuses.find(status => status.category?.key === 'done')?.id;
    const suggestedCompletion = lastVerified ?? done;
    const completionIds = [...new Set(preferences.completionIds ?? (suggestedCompletion ? [suggestedCompletion] : []))];
    const completionSource = preferences.completionIds !== undefined ? 'saved' :
        lastVerified ? 'verified-order' : done ? 'category' : 'manual';
    // Verified order runs from first to last. Fallback prefers In Progress, then ID.
    const suggestedOrder = catalog.verifiedStatusOrder ? [...catalog.verifiedStatusOrder].reverse() : [
        ...availableStatuses.filter(status => status.category?.key === 'indeterminate'),
        ...availableStatuses.filter(status => status.category?.key !== 'indeterminate'),
    ].map(status => status.id);
    const completion = new Set(completionIds);
    const proposedCycleIds = suggestedOrder.filter(id => !completion.has(id)).slice(0, 6);
    if (catalog.verifiedStatusOrder) proposedCycleIds.reverse();
    const cycleIds = [...new Set(preferences.cycleIds ?? proposedCycleIds)];

    return {
        completionIds, cycleIds, completionSource,
        overlappingStatusIds: cycleIds.filter(id => completion.has(id)),
        period: preferences.period ?? { preset: 'last-6-months' },
        visiblePercentiles: visiblePercentiles(preferences),
        filters: resolveSampleFilters(catalog, preferences),
    };
}

export function visiblePercentiles(preferences: AnalyticsPreferences) {
    return [...new Set(preferences.visiblePercentiles ?? ([50, 70, 85, 95, 98] as const))];
}

export function resolveSampleFilters(catalog: Pick<JiraCatalog, 'types' | 'priorities'>, preferences: AnalyticsPreferences) {
    const possibleTypes = catalog.types.filter(type => type.kind !== 'subtask-unknown');
    const priorityIds = catalog.priorities.map(priority => priority.id);
    return {
        typeIds: selected(possibleTypes.map(type => type.id),
            possibleTypes.filter(type => type.kind === 'standard').map(type => type.id), preferences.types),
        priorityIds: selected(priorityIds, priorityIds, preferences.priorities),
        includeUnknownPriority: preferences.priorities?.mode !== 'explicit' && !preferences.priorities?.exclude?.length,
        excludedResolutionIds: [...new Set(preferences.excludedResolutionIds ?? [])],
    };
}
