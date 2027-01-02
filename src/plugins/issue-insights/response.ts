import { kinds } from './prompt';
import type { Prepared } from './request';

type Finding = {
    issue: string; kind: typeof kinds[number]; text: string;
    certainty: 'reported' | 'possible' | 'unclear'; match: 'explicit' | 'semantic' | 'screen' | 'ambiguous';
    segments: number[]; state?: 'active' | 'resolved';
};
type Reason = 'size' | 'json' | 'envelope' | 'duplicate-field' | 'count' | 'fields' |
    'issue' | 'kind' | 'certainty' | 'match' | 'state' | 'text' | 'segments' |
    'duplicate-segment' | 'unknown-segment' | 'conflicting-duplicate' | 'merged-segments';

// Never put model text, field names from the payload or parser messages in errors.
export class ObservationError extends Error {
    constructor(readonly reason: Reason, readonly index?: number) {
        super('Invalid observation');
    }
}

function valid(condition: unknown, reason: Reason, index?: number): asserts condition {
    if (!condition) throw new ObservationError(reason, index);
}

// Secondary evidence for a mislabelled match must come from the cited speech,
// never the model's paraphrase. Keep words adjacent within one speech row.
function phrases(text: string) {
    const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const pairs = new Set<string>();
    for (let i = 1; i < words.length; i++) {
        const left = words[i - 1], right = words[i];
        if (left.length >= 4 && right.length >= 4 && /\p{L}/u.test(left) && /\p{L}/u.test(right)) {
            pairs.add(left + ' ' + right);
            // Narrow case variants, e.g. «по импорту» and «при импорте».
            if ((words[i - 2] === 'по' && /^[а-яё]{4,}у$/u.test(left)) ||
                (words[i - 2] === 'при' && /^[а-яё]{4,}е$/u.test(left)))
                pairs.add(left.slice(0, -1) + ' ' + right);
        }
    }
    return pairs;
}

function uniqueTitleMatch(request: Prepared, item: Finding) {
    const cited = new Set<string>();
    for (const id of item.segments) {
        for (const pair of phrases(request.spans[id].quote)) cited.add(pair);
    }
    let found = false;
    for (const card of request.issues) {
        const title = phrases(card.title ?? '');
        if (![...title].some(pair => cited.has(pair))) continue;
        if (card.id !== item.issue) return false;
        found = true;
    }
    return found;
}

function resolveMatch(request: Prepared, item: Finding): Finding['match'] {
    const { issue, segments, match } = item;
    if (match === 'ambiguous') return match;
    const candidate = request.candidates.get(issue)!;
    const spoken = segments.some(i => request.references.get(candidate.key)?.has(i));
    if (match === 'explicit' && spoken) return 'explicit';
    for (const [key, refs] of request.references) {
        if (key !== candidate.key && segments.some(i => refs.has(i))) return 'ambiguous';
    }
    if (spoken) return 'explicit';

    const overlaps = (frames: number[][]) => frames.some(rows => rows.some(id => segments.includes(id)));
    const displayed = overlaps(request.screen[issue] ?? []);
    if (match === 'screen' && displayed) return 'screen';
    if (!candidate.additional && !candidate.jira.length) return 'ambiguous';
    const selected = request.issues.find(i => i.id === issue)!;
    if (request.issues.some(i => i.id !== issue && i.title === selected.title &&
        i.description === selected.description)) return 'ambiguous';
    if (match === 'semantic') return 'semantic';

    // A missing reference alone cannot establish a semantic or screen link.
    if (Object.entries(request.screen).some(([id, frames]) => id !== issue && overlaps(frames)))
        return 'ambiguous';
    if (!uniqueTitleMatch(request, item)) return 'ambiguous';
    return displayed ? 'screen' : 'semantic';
}

export function parseObservations(raw: string, request: Prepared) {
    valid(typeof raw === 'string' && Buffer.byteLength(raw) <= 128 * 1024, 'size');
    let data;
    try { data = JSON.parse(raw); }
    catch { throw new ObservationError('json'); }
    valid(data && Object.keys(data).length === 1 && Array.isArray(data.observations), 'envelope');
    valid(data.observations.length <= 128, 'count');
    // JSON.parse keeps the last occurrence of a repeated property. Count
    // member names before accepting the closed, two-level object schema.
    let members = 0;
    for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) if (token === ':') members++;
    const rows = data.observations as Finding[];
    const expected = rows.reduce((count, row) => count + Object.keys(row ?? {}).length, 1);
    valid(members === expected, 'duplicate-field');
    const facts = new Map<string, Finding>();
    for (const [index, item] of rows.entries()) {
        valid(item && typeof item === 'object' && !Array.isArray(item) &&
            Object.keys(item).every(k => ['issue', 'kind', 'text', 'match', 'certainty', 'segments', 'state'].includes(k)),
            'fields', index);
        valid(request.candidates.has(item.issue), 'issue', index);
        valid(kinds.includes(item.kind), 'kind', index);
        valid(['reported', 'possible', 'unclear'].includes(item.certainty), 'certainty', index);
        valid(['explicit', 'semantic', 'screen', 'ambiguous'].includes(item.match), 'match', index);
        valid(!Object.hasOwn(item, 'state') || ['active', 'resolved'].includes(item.state!), 'state', index);
        valid(typeof item.text === 'string' && item.text.trim() && item.text.length <= 600 &&
            !/[\x00-\x1f\ud800-\udfff]/u.test(item.text), 'text', index);
        valid(Array.isArray(item.segments) && item.segments.length > 0 && item.segments.length <= 8, 'segments', index);
        valid(new Set(item.segments).size === item.segments.length, 'duplicate-segment', index);
        valid(item.segments.every(i => Number.isSafeInteger(i) && request.spans[i]), 'unknown-segment', index);
        item.text = item.text.normalize('NFC').trim().replace(/\s+/gu, ' ');
        item.match = resolveMatch(request, item);
        const key = JSON.stringify([item.issue, item.text]);
        const prior = facts.get(key);
        if (prior) {
            valid(prior.kind === item.kind && prior.state === item.state && prior.certainty === item.certainty &&
                prior.match === item.match, 'conflicting-duplicate', index);
            item.segments = [...new Set([...prior.segments, ...item.segments])];
            valid(item.segments.length <= 8, 'merged-segments', index);
        }
        facts.set(key, item);
    }
    return [...facts.values()].map(item => ({ ...item, segments: item.segments.sort((a, b) => a - b) }));
}
