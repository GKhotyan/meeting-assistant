import { isJiraId, isTimestamp } from './model';
import type { IssueSnapshot, JiraId, StatusHistoryInput, StatusInterval, StatusTransition } from './model';

type HistoryProblem = 'invalid-snapshot' | 'partial-history' | 'invalid-event' | 'conflicting-event'
    | 'discontinuous' | 'ambiguous-order' | 'status-mismatch';

export interface CompleteHistory {
    state: 'complete';
    snapshot: IssueSnapshot;
    initialStatusId: JiraId;
    transitions: readonly StatusTransition[];
    intervals: readonly StatusInterval[];
}

interface IncompleteHistory {
    state: 'incomplete';
    reason: HistoryProblem;
    retry: 'reload-history' | 'recheck-snapshot';
}

export type ReconstructedHistory = CompleteHistory | IncompleteHistory;

function incomplete(reason: HistoryProblem): IncompleteHistory {
    return { state: 'incomplete', reason, retry: reason === 'invalid-snapshot' ? 'recheck-snapshot' : 'reload-history' };
}

/** Iterative Hierholzer traversal of the reversed transitions, anchored at the known end status. */
function reverseTrail(group: readonly StatusTransition[], end: JiraId, ascending: boolean) {
    const outgoing = new Map<JiraId, StatusTransition[]>();
    for (const transition of group) {
        const edges = outgoing.get(transition.toId) ?? [];
        edges.push(transition);
        outgoing.set(transition.toId, edges);
    }
    for (const edges of outgoing.values()) {
        edges.sort((a, b) => {
            const fromA = a.fromId ?? '';
            const fromB = b.fromId ?? '';
            const order = fromA < fromB ? -1 : fromA > fromB ? 1 : 0;
            // Consume from the end. Parallel edges keep their source order in the result.
            return ascending ? -order : order;
        });
    }
    const stack: StatusTransition[] = [];
    const result: StatusTransition[] = [];
    let status: JiraId | null = end;
    while (true) {
        const edge: StatusTransition | undefined = status === null ? undefined : outgoing.get(status)?.pop();
        if (edge) {
            stack.push(edge);
            status = edge.fromId;
            continue;
        }
        const previous = stack.pop();
        if (!previous) break;
        result.push(previous);
        status = previous.toId;
    }
    // A disconnected or unbalanced group can exhaust the walk without producing a valid trail.
    if (result.length !== group.length || result.at(-1)?.toId !== end ||
        result.some((edge, index) => index > 0 && result[index - 1].toId !== edge.fromId)) return undefined;
    return result;
}

function orderGroup(group: readonly StatusTransition[], end: JiraId) {
    if (group.length === 1) return group[0].toId === end ? group : 'discontinuous';
    const first = reverseTrail(group, end, true);
    if (!first) return 'discontinuous';
    const last = reverseTrail(group, end, false)!;
    // The lexicographic extremes differ only if more than one status sequence is possible.
    // Parallel edges with identical endpoints do not create a different status sequence.
    if (first.some((edge, index) => edge.fromId !== last[index].fromId)) return 'ambiguous-order';
    return first;
}

function preferredLabel(a: string | undefined, b: string | undefined) {
    if (!a) return b;
    return !b || a <= b ? a : b;
}

export function reconstructHistory(snapshot: IssueSnapshot, input: StatusHistoryInput): ReconstructedHistory {
    const { issue, asOfMs } = snapshot;
    const { id, projectId, type, status, createdMs, updatedMs } = issue;
    if (![id, projectId, type.id, status.id].every(isJiraId) ||
        [issue.priority, issue.resolution].some(value => value != null && !isJiraId(value.id)) ||
        ![createdMs, updatedMs, asOfMs].every(isTimestamp) || createdMs > updatedMs || updatedMs > asOfMs ||
        !Number.isSafeInteger(asOfMs - createdMs)) return incomplete('invalid-snapshot');
    if (!input.complete) return incomplete('partial-history');

    // The issue ID is fixed by the snapshot. Within that issue Jira assigns (historyId, itemIndex).
    const unique = new Map<string, StatusTransition>();
    for (const event of input.events) {
        const { historyId, itemIndex, atMs, fromId, toId } = event;
        if (!isJiraId(historyId) || !isJiraId(toId) ||
            !(isJiraId(fromId) || (fromId === null && atMs === createdMs)) ||
            !Number.isSafeInteger(itemIndex) || itemIndex < 0 ||
            !isTimestamp(atMs) || atMs < createdMs || atMs > updatedMs) return incomplete('invalid-event');

        const key = `${historyId}:${itemIndex}`;
        const earlier = unique.get(key);
        if (!earlier) {
            unique.set(key, { ...event, toId });
        } else {
            if (earlier.atMs !== atMs || earlier.fromId !== fromId || earlier.toId !== toId) return incomplete('conflicting-event');
            const fromLabel = preferredLabel(earlier.fromLabel, event.fromLabel);
            const toLabel = preferredLabel(earlier.toLabel, event.toLabel);
            unique.set(key, { ...earlier, ...(fromLabel && { fromLabel }), ...(toLabel && { toLabel }) });
        }
    }

    const chronological = [...unique.values()].sort((a, b) => a.atMs - b.atMs);
    const transitions = new Array<StatusTransition>(chronological.length);
    let nextStatus: JiraId | null = status.id;
    // Walk groups newest first. The current snapshot anchors the last group, which in turn
    // anchors its predecessor. The start of a valid trail is fixed once its end is known.
    for (let end = chronological.length; end > 0;) {
        let start = end - 1;
        while (start > 0 && chronological[start - 1].atMs === chronological[start].atMs) start--;
        const group = chronological.slice(start, end);
        if (nextStatus === null) return incomplete('discontinuous');
        if (end === chronological.length && !group.some(event => event.toId === nextStatus)) return incomplete('status-mismatch');
        const ordered = orderGroup(group, nextStatus);
        if (typeof ordered === 'string') return incomplete(ordered);
        ordered.forEach((event, index) => { transitions[start + index] = event; });
        nextStatus = ordered[0].fromId;
        end = start;
    }

    const initialStatusId = nextStatus ?? transitions[0].toId;
    const intervals: StatusInterval[] = [];
    let currentStatus = initialStatusId;
    let startMs = createdMs;
    for (const transition of transitions) {
        if (transition.fromId !== null) {
            intervals.push({ statusId: currentStatus, startMs, endMs: transition.atMs, current: false });
        }
        currentStatus = transition.toId;
        startMs = transition.atMs;
    }
    intervals.push({ statusId: currentStatus, startMs, endMs: asOfMs, current: true });
    return { state: 'complete', snapshot, initialStatusId, transitions, intervals };
}
