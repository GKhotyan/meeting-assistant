/** @typedef {import('../model').PeriodSelection} PeriodSelection */

const monthsByPreset = { 'last-3-months': 3, 'last-6-months': 6, 'last-12-months': 12 };
const offsetProbeMs = 36 * 3_600_000;

/** @param {string} value */
function parseDate(value) {
    if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
    const date = new Date(value + 'T00:00:00.000Z');
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value ? date : undefined;
}

/** @param {Date} date @param {number} days */
function addDays(date, days) {
    const next = new Date(+date);
    next.setUTCDate(next.getUTCDate() + days);
    return next;
}

/** @param {Date} date @param {number} months */
function subtractMonths(date, months) {
    const target = new Date(+date);
    target.setUTCDate(1);
    target.setUTCMonth(target.getUTCMonth() - months + 1, 0);
    target.setUTCDate(Math.min(target.getUTCDate(), date.getUTCDate()));
    return target;
}

// UTC setters operate on the calendar components without consulting the host time zone.
/** @param {Intl.DateTimeFormat} formatter @param {number} instant */
function wallClock(formatter, instant) {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
    const date = new Date(0);
    const year = parts.era === 'BC' ? 1 - Number(parts.year) : Number(parts.year);
    date.setUTCFullYear(year, Number(parts.month) - 1, Number(parts.day));
    date.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);
    return date;
}

/** @param {Intl.DateTimeFormat} formatter @param {Date} date */
function dayBoundary(formatter, date) {
    const midnight = +date;
    const candidates = [midnight - offsetProbeMs, midnight + offsetProbeMs].map(probe =>
        midnight - (+wallClock(formatter, probe) - probe)).sort((a, b) => a - b);
    // If midnight repeats, use the earlier instant. If midnight is skipped, return the
    // first instant after the gap, which can be on the next date when a full day is skipped.
    for (const candidate of candidates) if (+wallClock(formatter, candidate) === midnight) return candidate;
    let [before, after] = candidates;
    while (after - before > 1) {
        const mid = before + Math.floor((after - before) / 2);
        if (+wallClock(formatter, mid) < midnight) before = mid;
        else after = mid;
    }
    return after;
}

/** @param {string} reason */
function invalid(reason) {
    return { state: /** @type {const} */ ('invalid'), reason };
}

/**
 * Pass the browser's IANA zone from the caller (Intl.DateTimeFormat().resolvedOptions().timeZone).
 * @param {PeriodSelection} period
 * @param {{ timeZone: string; nowMs: number }} clock
 */
export function calendarRange(period, { nowMs, timeZone }) {
    if (typeof timeZone !== 'string' || !timeZone) return invalid('invalid-time-zone');
    let formatter;
    try {
        formatter = new Intl.DateTimeFormat('en-US', {
            timeZone, calendar: 'gregory', numberingSystem: 'latn', era: 'short',
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
        });
    } catch (error) {
        if (error instanceof RangeError) return invalid('invalid-time-zone');
        throw error;
    }

    let start;
    let end;
    if (period.preset === 'custom') {
        start = parseDate(period.startDate);
        const last = parseDate(period.endDate);
        if (!start || !last) return invalid('invalid-date');
        if (start > last) return invalid('reversed-range');
        end = addDays(last, 1);
    } else {
        if (!Number.isSafeInteger(nowMs) || !Number.isFinite(+new Date(nowMs))) return invalid('invalid-reference');
        const today = wallClock(formatter, nowMs);
        today.setUTCHours(0, 0, 0, 0);
        end = addDays(today, 1);
        start = period.preset === 'last-30-days'
            ? addDays(today, -29)
            : subtractMonths(end, monthsByPreset[period.preset]);
    }
    if (!Number.isFinite(+start) || !Number.isFinite(+end)) return invalid('invalid-date');
    const startMs = dayBoundary(formatter, start);
    const endMs = dayBoundary(formatter, end);
    if (startMs >= endMs) return invalid('empty-range');
    return { state: /** @type {const} */ ('valid'), startMs, endMs };
}

/**
 * Select a candidate for the local points request. The server still checks its
 * coverage and signs the range used by the points and issue reads.
 * @param {import('../model').TimeRange} requested
 * @param {PeriodSelection['preset']} preset
 * @param {(import('../model').TimeRange & { checkedAtMs: number, statusIds: readonly string[] }) | undefined} snapshot
 * @param {readonly string[]} completionIds
 */
export function pointsRange(requested, preset, snapshot, completionIds) {
    if (preset === 'custom' || !snapshot || !completionIds.length) return requested;
    const endMs = Math.min(snapshot.endMs, snapshot.checkedAtMs);
    if (requested.startMs < snapshot.startMs || requested.startMs >= endMs || requested.endMs <= endMs ||
        completionIds.some(id => !snapshot.statusIds.includes(id))) return requested;
    return { startMs: requested.startMs, endMs };
}
