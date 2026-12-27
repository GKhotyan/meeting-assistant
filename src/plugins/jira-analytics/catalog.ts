import type { JiraIssueType, JiraNamedValue, JiraPriority, JiraProjectIssue, JiraStatus, JiraStatusChange } from '../../plugin-sdk';
import { classifyIssueType, isJiraId } from './model';
import type { AnalyticsPreferences, IssueTypeKind, JiraId, OptionSelection } from './model';

type CatalogSource = 'jira' | 'observed' | 'historical' | 'saved';
type CatalogEntry<T> = T & { source: CatalogSource };
type CatalogType = CatalogEntry<JiraIssueType> & { kind: Exclude<IssueTypeKind, 'subtask'> };
type CatalogPriority = CatalogEntry<JiraPriority & { id: JiraId }> & { color: string };

export interface CatalogInput {
    types?: readonly JiraIssueType[];
    workflowStatuses?: readonly (JiraIssueType & { statuses: readonly JiraStatus[] })[];
    priorities?: readonly JiraPriority[];
    resolutions?: readonly JiraNamedValue[];
    issues?: readonly JiraProjectIssue[];
    events?: Iterable<JiraStatusChange>;
    /** Explicitly verified upstream. The order of workflowStatuses/statuses is not evidence. */
    verifiedStatusOrder?: readonly JiraId[];
    nonEpicTypeIds?: ReadonlySet<JiraId>;
    priorityColors?: Readonly<Record<JiraId, string>>;
    partial?: boolean;
}

export interface JiraCatalog {
    statuses: readonly CatalogEntry<JiraStatus>[];
    types: readonly CatalogType[];
    priorities: readonly (CatalogPriority | { id: null; name: string; color: string })[];
    resolutions: readonly CatalogEntry<JiraNamedValue>[];
    statusIdsByType: ReadonlyMap<JiraId, readonly JiraId[]>;
    verifiedStatusOrder?: readonly JiraId[];
    priorityColors: Readonly<Record<JiraId, string>>;
    partial: boolean;
}

function byId<T extends { id: JiraId }>(a: T, b: T) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function selectedIds<T>(selection?: OptionSelection<T>): readonly T[] {
    if (!selection) return [];
    return selection.mode === 'explicit' ? selection.ids : [...(selection.include ?? []), ...(selection.exclude ?? [])];
}

function namedCatalog<T extends JiraNamedValue>(
    current: readonly T[], observed: readonly T[], saved: readonly (JiraId | null)[], label: string,
    historical: readonly T[] = [],
) {
    const values = new Map<JiraId, CatalogEntry<T>>();
    const sources = [['jira', current], ['observed', observed], ['historical', historical]] as const;
    for (const [source, entries] of sources) {
        for (const entry of entries) {
            const existing = values.get(entry.id);
            // Lower-priority sources can fill missing DTO fields without replacing current values.
            values.set(entry.id, { ...entry, ...existing, source: existing?.source ?? source,
                name: existing?.name || entry.name });
        }
    }
    for (const id of saved) {
        if (isJiraId(id) && !values.has(id)) values.set(id, { id, name: '', source: 'saved' } as CatalogEntry<T>);
    }
    return [...values.values()].sort(byId).map(value => ({
        ...value, name: value.name || `Unknown ${label} (ID ${value.id})`,
    }));
}

function historicalStatuses(events: Iterable<JiraStatusChange>) {
    const statuses = new Map<JiraId, { id: JiraId; name: string; atMs: number }>();
    for (const event of events) {
        for (const [id, label] of [[event.fromId, event.fromLabel], [event.toId, event.toLabel]] as const) {
            if (!isJiraId(id)) continue;
            const current = statuses.get(id);
            if (!current || (label && (!current.name || current.atMs < event.atMs ||
                (current.atMs === event.atMs && label < current.name)))) {
                statuses.set(id, { id, name: label || '', atMs: event.atMs });
            }
        }
    }
    return [...statuses.values()].map(({ id, name }) => ({ id, name }));
}

// Foreground colors drawn from the app's links and status labels, against its light surface.
const priorityPalette = ['#2d52b5', '#216443', '#9d2332', '#946211', '#627086', '#203e93'];
const neutralPriorityColor = '#627086';

function contrastingColor(value: string | undefined) {
    if (!value || !/^#[\da-f]{6}$/i.test(value)) return undefined;
    const [r, g, b] = [1, 3, 5].map(index => {
        const channel = parseInt(value.slice(index, index + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    // WCAG non-text contrast (3:1) against the app's #f6f8fb surface.
    return (0.937 + 0.05) / (luminance + 0.05) >= 3 ? value.toLowerCase() : undefined;
}

function assignPriorityColors(priorities: readonly JiraPriority[], ...saved: (Readonly<Record<JiraId, string>> | undefined)[]) {
    const assigned = new Map<JiraId, string>();
    const used = new Set([neutralPriorityColor]);
    const available = (color?: string): color is string => !!color && !used.has(color);
    for (const colors of saved) {
        for (const [id, value] of Object.entries(colors ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            const color = contrastingColor(value);
            if (!isJiraId(id) || assigned.has(id) || !available(color)) continue;
            assigned.set(id, color);
            used.add(color);
        }
    }
    // Reserve all usable Jira colors before filling in the missing and colliding assignments.
    for (const { id, statusColor } of priorities) {
        const color = contrastingColor(statusColor);
        if (assigned.has(id) || !available(color)) continue;
        assigned.set(id, color);
        used.add(color);
    }
    let shade = 0;
    for (const { id } of priorities) {
        if (assigned.has(id)) continue;
        let color = priorityPalette.find(available);
        while (!color) {
            // Odd multiplier permutes 21-bit colors. Each RGB channel stays below 128.
            const rgb = (shade++ * 0x135b5) & 0x1fffff;
            const channels = [rgb >> 14, (rgb >> 7) & 127, rgb & 127];
            const candidate = '#' + channels.map(channel => channel.toString(16).padStart(2, '0')).join('');
            if (available(candidate)) color = candidate;
        }
        assigned.set(id, color);
        used.add(color);
    }
    return Object.fromEntries(assigned);
}

export function buildCatalog(input: CatalogInput, preferences: AnalyticsPreferences = {}, preferredColors?: CatalogInput['priorityColors']): JiraCatalog {
    const groups = input.workflowStatuses ?? [];
    const issues = input.issues ?? [];
    const projectTypes = groups.map(({ statuses: _statuses, ...type }) => type);
    const types = namedCatalog([...(input.types ?? []), ...projectTypes], issues.map(issue => issue.type),
        selectedIds(preferences.types), 'issue type').flatMap(type => {
        const inferred = classifyIssueType(type);
        const kind = inferred === 'epic-unknown' && input.nonEpicTypeIds?.has(type.id) ? 'standard' : inferred;
        return kind === 'subtask' ? [] : [{ ...type, kind }];
    });
    const kinds = new Map(types.map(type => [type.id, type.kind]));
    const relevantIssues = issues.filter(issue => {
        const kind = classifyIssueType(issue.type);
        return kind !== 'subtask' && kinds.has(issue.type.id) && kinds.get(issue.type.id) !== 'subtask-unknown';
    });
    const relevantGroups = groups.filter(group => kinds.has(group.id));
    const statusIdsByType = new Map<JiraId, readonly JiraId[]>();
    for (const group of relevantGroups) {
        const existing = statusIdsByType.get(group.id) ?? [];
        statusIdsByType.set(group.id, [...new Set([...existing, ...group.statuses.map(status => status.id)])].sort());
    }

    const statuses = namedCatalog(relevantGroups.flatMap(group => group.statuses),
        relevantIssues.map(issue => issue.status), [...(preferences.completionIds ?? []), ...(preferences.cycleIds ?? [])],
        'status', historicalStatuses(input.events ?? []));
    const priorities = namedCatalog(input.priorities ?? [], relevantIssues.flatMap(issue => issue.priority ?? []),
        selectedIds(preferences.priorities), 'priority');
    const resolutions = namedCatalog(input.resolutions ?? [], relevantIssues.flatMap(issue => issue.resolution ?? []),
        preferences.excludedResolutionIds ?? [], 'resolution');
    const priorityColors = assignPriorityColors(priorities, preferredColors, input.priorityColors);

    const proposedOrder = input.verifiedStatusOrder;
    const currentIds = new Set(statuses.filter(status => status.source === 'jira' || status.source === 'observed')
        .map(status => status.id));
    const orderIsVerified = proposedOrder?.length && new Set(proposedOrder).size === proposedOrder.length &&
        proposedOrder.every(id => currentIds.has(id));
    return {
        statuses, types, resolutions, statusIdsByType, priorityColors, partial: input.partial === true,
        priorities: [{ id: null, name: 'No priority', color: neutralPriorityColor },
            ...priorities.map(priority => ({ ...priority, color: priorityColors[priority.id] }))],
        ...(orderIsVerified && { verifiedStatusOrder: [...proposedOrder] }),
    };
}
