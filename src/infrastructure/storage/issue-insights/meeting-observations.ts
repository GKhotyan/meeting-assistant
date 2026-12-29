import type { Detail, Evidence, Link, MeetingObservations, Range, Saved } from './contracts';
import type { decisions } from './projection';

type PacketView = { original: Saved; effective: NonNullable<Detail['effective']> };
type Position = Range & { startMs: number | null };
type Discussion = { position: Position; group: MeetingObservations['groups'][number] };

function compare(a: Position, b: Position) {
    const missing = Number.MAX_SAFE_INTEGER;
    return (a.startMs ?? missing) - (b.startMs ?? missing) ||
        (a.segment ?? missing) - (b.segment ?? missing) || a.firstChar - b.firstChar || a.endChar - b.endChar;
}

export function readableObservations({ original, effective }: PacketView, edits: ReturnType<typeof decisions>,
    issueKeys: readonly [string, string][]) {
    if (!effective.observations.length) return [];
    // An unmatched link correction may be a rejection with no identifiable counterpart.
    if (edits.some(e => e.disposition === 'pending' && e.patch.target === 'link'))
        return [];
    const allowed = new Map(issueKeys);
    const links = [...original.mentions, ...effective.mentions].map(m => m.resolution);
    const privateKeys = new Set(links.filter(l => l.issueId && !allowed.has(l.issueId)).map(l => l.verifiedKey));
    const visibleKeys = new Set([...allowed.values()].filter(key => !privateKeys.has(key)));
    for (const l of links) {
        if (l.issueId && allowed.has(l.issueId) && !privateKeys.has(l.verifiedKey)) visibleKeys.add(l.verifiedKey);
    }
    const originalLinks = new Map(original.mentions.map(m => [m.ref, m.resolution]));
    const mentions = new Map(effective.mentions.map(m => [m.ref, m]));
    const corrections = new Map(edits.filter(e => e.disposition === 'applied').map(e => [e.anchor, e]));
    const permitted = (l: Link) => !l.issueId || allowed.has(l.issueId);
    const canReadEdit = (anchor: string) => {
        const edit = corrections.get(anchor);
        return !edit || ((!edit.issueContext || allowed.has(edit.issueContext)) &&
            (edit.patch.target !== 'link' || permitted(edit.patch.value)));
    };
    const hasRestrictedKey = (text: string) => [...text.matchAll(/\b[A-Z][A-Z0-9_]*-[1-9]\d*\b/gi)]
        .some(([key]) => privateKeys.has(key.toUpperCase()) ||
            (key === key.toUpperCase() && !visibleKeys.has(key)));
    const blockedRanges = new Map<number | null, Range[]>();
    const blockedQuotes = new Set<string>();
    const readable = effective.observations.filter(o => {
        const m = mentions.get(o.ref)!;
        const basis = m.locator.channel === 'transcript' && m.locator.basis?.key;
        if (!o.review && permitted(originalLinks.get(o.ref)!) && permitted(m.resolution) &&
            canReadEdit(m.anchor) && canReadEdit(o.anchor) && (!basis || visibleKeys.has(basis)) &&
            !hasRestrictedKey(o.body) && o.evidence.every(e => !hasRestrictedKey(e.quote))) return true;
        for (const range of o.evidence) {
            blockedQuotes.add(range.quote);
            const ranges = blockedRanges.get(range.segment);
            if (ranges) ranges.push(range);
            else blockedRanges.set(range.segment, [range]);
        }
        return false;
    });

    const sharesRestrictedEvidence = (e: Evidence) => blockedQuotes.has(e.quote) ||
        blockedRanges.get(e.segment)?.some(r => r.firstChar < e.endChar && e.firstChar < r.endChar);
    return readable.filter(o => !o.evidence.some(sharesRestrictedEvidence));
}

export function meetingObservations(data: PacketView, edits: ReturnType<typeof decisions>,
    issueKeys: readonly [string, string][]): Pick<MeetingObservations, 'groups' | 'limited'> {
    const { effective } = data;
    const mentions = new Map(effective.mentions.map(m => [m.ref, m]));
    const ordered = readableObservations(data, edits, issueKeys)
        .map(o => ({ o, evidence: [...o.evidence].sort(compare) }))
        .sort((a, b) => compare(a.evidence[0], b.evidence[0]));
    const segmentTimes = new Map<number, number>();
    for (const { evidence } of ordered) for (const { segment, startMs } of evidence) {
        if (segment !== null && startMs !== null) segmentTimes.set(segment, startMs);
    }
    const discussions = new Map<string | null, Discussion>();
    for (const { o, evidence } of ordered) {
        const { resolution, locator } = mentions.get(o.ref)!;
        const issueId = resolution.link === 'verified' ? resolution.issueId : null;
        const first = evidence[0];
        const anchor = locator.channel === 'transcript' ?
            { ...locator, startMs: locator.segment === null ? null : segmentTimes.get(locator.segment) ?? null } : first;
        const position = compare(anchor, first) < 0 ? anchor : first;
        let item = discussions.get(issueId);
        if (!item) {
            item = { position, group: { issueId, observations: [] } };
            discussions.set(issueId, item);
        } else if (compare(position, item.position) < 0) item.position = position;
        item.group.observations.push({
            kind: o.kind, body: o.body, certainty: o.certainty,
            atMs: first.startMs,
            evidence: evidence.map(({ quote, startMs }) => ({ quote, atMs: startMs })),
        });
    }
    const groups = [...discussions.values()].sort((a, b) =>
        Number(a.group.issueId === null) - Number(b.group.issueId === null) || compare(a.position, b.position));
    return { limited: ordered.length !== effective.observations.length, groups: groups.map(d => d.group) };
}
