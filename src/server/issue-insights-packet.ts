import type { Link, Mention, Observation, Packet } from '../infrastructure/storage/issue-insights/contracts';
import { ensure, StorageError } from '../infrastructure/storage/issue-insights/errors';
import type { MeetingContext } from '../plugins/issue-insights/context';
import { prefix, type Prepared } from '../plugins/issue-insights/request';
import { parseObservations } from '../plugins/issue-insights/response';

export function observationPacket(raw: string, c: MeetingContext, request: Prepared, checkedMs: number): Packet {
    let findings;
    try { findings = parseObservations(raw, request); }
    catch { throw new StorageError('invalid'); }
    const mentions = new Map<string, Mention>();
    const observations: Observation[] = [];
    for (const item of findings) {
        const candidate = request.candidates.get(item.issue)!;
        const { key, candidateIds, additional } = candidate;
        ensure(candidateIds.length > 0, 'denied');
        const card = candidate.jira.find(d => d.identity?.id === candidateIds[0])?.identity;
        const resolution: Link = item.match === 'ambiguous'
            ? { link: 'ambiguous', method: 'hint', issueId: null, verifiedKey: null, checkedMs: null }
            : candidateIds.length > 1
            ? { link: 'candidate', method: 'hint', issueId: null, verifiedKey: null, checkedMs: null }
            : { link: 'verified', method: 'direct', issueId: candidateIds[0], verifiedKey: key,
                checkedMs: additional ? Date.parse(c.additional!.receivedAt) : card?.checkedMs ?? checkedMs };
        const evidence = item.segments.map(i => {
            const span = request.spans[i];
            const turn = span.segment === null ? undefined : c.segments[span.segment];
            const timed = turn && c.audioId && Number.isSafeInteger(turn.startMs) && Number.isSafeInteger(turn.endMs);
            return { ...span, audioId: timed ? c.audioId : null, audioStartMs: timed ? c.audioStartMs : null,
                startMs: timed ? turn.startMs : null, endMs: timed ? turn.endMs : null };
        });
        // This is a discussion anchor, not a claim that the Jira key was spoken.
        const index = item.match === 'explicit'
            ? item.segments.find(i => request.references.get(key)?.has(i))! : item.segments[0];
        const { segment, firstChar, quote } = request.spans[index];
        const spelling = prefix(quote.trimStart(), 256);
        const start = firstChar + quote.length - quote.trimStart().length;
        const locator = { channel: 'transcript' as const, segment, firstChar: start, endChar: start + spelling.length,
            basis: { match: item.match, key } };
        const anchor = JSON.stringify(locator);
        if (!mentions.has(anchor)) mentions.set(anchor, {
            ref: 'm' + mentions.size, spelling, locator, role: 'discussion', resolution,
        });
        observations.push({
            oid: 'o' + observations.length, ref: mentions.get(anchor)!.ref, kind: item.kind, body: item.text,
            origin: 'model', certainty: item.certainty, state: item.state ?? null, category: null,
            episodeId: null, eventMs: null, eventBasis: null, evidence: [evidence[0], ...evidence.slice(1)],
        });
    }
    return { mentions: [...mentions.values()], observations };
}
