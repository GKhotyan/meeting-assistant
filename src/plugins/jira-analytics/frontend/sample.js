/** @typedef {import('../model').ScatterplotPoint} ScatterplotPoint */
/** @typedef {import('../model').SampleFilters} SampleFilters */
/** @typedef {import('../model').TimeRange} TimeRange */
/** @typedef {import('../model').PercentileRank} PercentileRank */

/** @type {readonly PercentileRank[]} */
export const ranks = [30, 50, 70, 85, 95, 98];

/** @param {ScatterplotPoint} a @param {ScatterplotPoint} b */
function samePoint(a, b) {
    return a.completionMs === b.completionMs && a.cycleMs === b.cycleMs && a.cycleDays === b.cycleDays &&
        a.typeId === b.typeId && a.priorityId === b.priorityId && a.resolutionId === b.resolutionId;
}

/** @param {ScatterplotPoint} a @param {ScatterplotPoint} b */
function comparePoints(a, b) {
    return a.cycleMs - b.cycleMs || (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0);
}

/**
 * @param {readonly ScatterplotPoint[]} points
 * @param {TimeRange} range
 * @param {SampleFilters} filters
 * @param {readonly PercentileRank[]} visibleRanks
 */
export function buildSample(points, range, filters, visibleRanks) {
    const typeIds = new Set(filters.typeIds);
    const priorityIds = new Set(filters.priorityIds);
    const excludedResolutions = new Set(filters.excludedResolutionIds);
    const visible = new Set(visibleRanks);
    /** @type {Map<string, ScatterplotPoint>} */
    const unique = new Map();
    const conflicts = new Set();
    for (const point of points) {
        const previous = unique.get(point.issueId);
        if (!previous) unique.set(point.issueId, point);
        else if (!samePoint(previous, point)) conflicts.add(point.issueId);
    }
    const exclusions = { unknownPriority: 0, unknownResolution: 0, conflictingIssues: conflicts.size };
    let filteredOut = 0;
    const filtered = [];
    for (const point of unique.values()) {
        if (conflicts.has(point.issueId) || point.completionMs < range.startMs || point.completionMs >= range.endMs) continue;
        if (!typeIds.has(point.typeId)) {
            filteredOut++;
            continue;
        }
        if (point.priorityId === undefined) {
            if (!filters.includeUnknownPriority) {
                exclusions.unknownPriority++;
                continue;
            }
        } else if (!priorityIds.has(point.priorityId)) {
            filteredOut++;
            continue;
        }
        if (point.resolutionId === undefined) {
            if (excludedResolutions.size) {
                exclusions.unknownResolution++;
                continue;
            }
        } else if (excludedResolutions.has(point.resolutionId)) {
            filteredOut++;
            continue;
        }
        filtered.push(point);
    }
    filtered.sort(comparePoints);
    const sortedCycleMs = filtered.map(point => point.cycleMs);
    const completedIssues = sortedCycleMs.length;
    /** @type {Partial<Record<PercentileRank, number>>} */
    const percentiles = {};
    const lines = [];
    if (completedIssues) {
        for (const rank of ranks) {
            const cycleMs = sortedCycleMs[Math.ceil(rank * completedIssues / 100) - 1];
            percentiles[rank] = cycleMs;
            if (visible.has(rank)) lines.push({ rank, cycleMs });
        }
    }

    return {
        points: filtered, sortedCycleMs, percentiles, lines, exclusions, filteredOut,
        kpis: { completedIssues, medianMs: percentiles[50] ?? null, p85Ms: percentiles[85] ?? null, p95Ms: percentiles[95] ?? null },
        smallSample: completedIssues > 0 && completedIssues < 20,
    };
}
