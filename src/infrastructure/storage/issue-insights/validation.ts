import { createHash } from 'node:crypto';
import type { Command, Current, Evidence, Fact, Fresh, Input, Link, Mention, Observation, Packet, Patch, Range, Scope, Source } from './contracts';
import { ensure } from './errors';

const kinds = ['blocker', 'dependency', 'decision', 'risk', 'requirement_change', 'clarification', 'progress',
    'resolution', 'open_question', 'action_item', 'other'];
const states = ['active', 'resolved', 'unknown'];
const certainty = ['reported', 'possible', 'unclear'];
const factKeys = 'kind body certainty state category episodeId eventMs eventBasis';
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const id = (v: string) => typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(v);
const jira = (v: string) => typeof v === 'string' && /^\d{1,32}$/.test(v);
const hash = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const ms = (n: number) => Number.isSafeInteger(n) && Math.abs(n) <= 8640000000000000;
const index = (n: number) => Number.isSafeInteger(n) && n >= 0;
const text = (s: string, n: number) => typeof s === 'string' && s.length <= n && !!s.trim() &&
    !/[\0\ud800-\udfff]/u.test(s);

function exact(value: unknown, required: string, optional = '') {
    ensure(value && typeof value === 'object' && !Array.isArray(value));
    const keys = required ? required.split(' ') : [];
    const extra = optional.split(' ');
    ensure(keys.every(k => Object.hasOwn(value, k)) &&
        Object.keys(value).every(k => keys.includes(k) || (k && extra.includes(k))));
}

export function digest(tag: string, ...args: unknown[]) {
    return createHash('sha256').update(JSON.stringify(['insights/v1/' + tag, ...args],
        (_, v) => v && typeof v === 'object' && !Array.isArray(v)
            ? Object.keys(v).sort().map(k => [k, v[k]]) : v)).digest('hex');
}
export const profileHash = (input: Input) => digest('profile', input.profile);
export const inputHash = (scope: Scope, mid: string, createdMs: number, input: Input) =>
    digest('input', scope, mid, createdMs, input.transcriptVer,
        // The model profile already hashes the actual projected context. Keep
        // raw snapshot versions separately for admission and provenance.
        input.profile.extractor.startsWith('issue-llm-') ? input.sourcesHash.split(':')[0] : input.sourcesHash,
        profileHash(input), input.coverage);

export function freshness(saved: Input | null, current: Current, pending: boolean): Fresh {
    if (!saved) return { state: 'missing' };
    if (!current || current === 'unverified') return { state: 'unavailable', reason: current || 'source' };
    const reasons: Extract<Fresh, { state: 'stale' }>['reasons'][number][] = [];
    if (saved.transcriptVer !== current.transcriptVer) reasons.push('transcript');
    // Keep already validated speech timestamps after media cleanup. Never use
    // this exception to admit a new publication against a missing anchor.
    const archived = current.archivedAudio && 'run' in saved;
    const sources = saved.profile.extractor.startsWith('issue-llm-') && current.analysisSources ||
        current.sourcesHash;
    if (archived ? saved.sourcesHash.split(':')[1] !== sources.split(':')[1]
        : saved.sourcesHash !== sources) reasons.push('sources');
    // A local source lookup has no model selection. Compare the selected
    // profile separately at analysis preview.
    const sourceOnly = 'run' in saved && saved.profile.extractor.startsWith('issue-llm-') &&
        current.profile.extractor === 'structured-transcript-v1';
    if (!sourceOnly && profileHash(saved) !== profileHash(current)) reasons.push('profile');
    if (saved.coverage !== current.coverage) reasons.push('coverage');
    if (pending) reasons.push('review');
    return reasons.length ? { state: 'stale', reasons } : { state: 'current' };
}

function validateInput(i: Input) {
    exact(i, 'transcriptVer sourcesHash profile coverage');
    exact(i.profile, 'extractor model paramsHash promptHash destinationHash');
    ensure(['complete', 'partial'].includes(i.coverage) && text(i.profile.extractor, 128) && text(i.profile.model, 256) &&
        typeof i.sourcesHash === 'string' && /^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(i.sourcesHash) &&
        [i.transcriptVer, i.profile.paramsHash, i.profile.promptHash, i.profile.destinationHash].every(hash));
}

export function validateCommand(c: Command) {
    const { p } = c;
    if ('access' in p) {
        const a = p.access;
        ensure(ms(a.checkedMs) && [a.ticket, a.bindingRev, a.activation].every(id));
        if (a.mid !== undefined) {
            exact(a, 'scope ticket bindingRev activation checkedMs mid');
            ensure('mid' in p && a.mid === p.mid && ['getProcessingState', 'getMeetingObservations',
                'beginAttempt', 'saveMeetingResult'].includes(c.op), 'denied');
            if ('input' in p) ensure(p.input.profile.extractor.startsWith('issue-llm-'), 'denied');
        } else {
            exact(a, 'scope ticket accessRev bindingRev snapshotRev criteriaRev activation checkedMs');
            ensure(id(a.accessRev) && id(a.snapshotRev) && text(a.criteriaRev, 512));
        }
    }
    if ('access' in p || 'scope' in p) {
        const s = 'access' in p ? p.access.scope : p.scope;
        exact(s, 'site localProject jiraProject connectionId scopeRev');
        ensure(text(s.site, 256) && URL.canParse(s.site) && s.site.startsWith('https://') && new URL(s.site).origin === s.site &&
            id(s.localProject) && id(s.scopeRev) && jira(s.jiraProject) && hash(s.connectionId));
    }
    if ('mid' in p) ensure(id(p.mid));
    if ('issueId' in p) ensure(jira(p.issueId));
    if ('run' in p) ensure(id(p.run));
    if ('expectedRev' in p) ensure(index(p.expectedEdit) && index(p.expectedRev));
    if ('input' in p) validateInput(p.input);
    const guard = 'access mid expectedRev expectedEdit ';
    switch (c.op) {
        case 'beginAttempt':
            exact(p, guard + 'createdMs input run force');
            ensure(ms(c.p.createdMs) && typeof c.p.force === 'boolean');
            break;
        case 'saveMeetingResult':
            exact(p, guard + 'run input packet expectedPreviousRun');
            ensure(c.p.expectedPreviousRun === null || id(c.p.expectedPreviousRun));
            break;
        case 'finishUnsuccessful':
            exact(p, 'scope mid run status error');
            ensure(['cancelled', 'failed', 'interrupted'].includes(c.p.status) && (c.p.error === null ||
                ['invalid', 'stale', 'denied', 'io', 'space', 'timeout', 'unknown'].includes(c.p.error)));
            break;
        case 'saveManualCorrection':
            exact(p, guard + 'cid anchor baseRun patch');
            ensure(id(c.p.cid) && hash(c.p.anchor) && id(c.p.baseRun));
            validatePatch(c.p.patch);
            break;
        case 'getMeetingResult': case 'getMeetingObservations': exact(p, 'access mid'); break;
        case 'getProcessingState':
            exact(p, 'access mid', 'view');
            if ('view' in p) ensure(c.p.view === true);
            break;
        case 'checkFreshness':
            exact(p, 'access mid current');
            if (c.p.current !== null) validateInput(c.p.current);
            break;
        case 'getIssueHistory': {
            if ('meetingView' in p) {
                exact(p, 'access issueId meetingView', 'cursor limit');
                ensure(p.meetingView === true);
                break;
            }
            exact(p, 'access issueId', 'cursor limit period clock kinds certainty state category includeStale');
            const q = c.p;
            if ('kinds' in q) ensure(Array.isArray(q.kinds) && q.kinds.length && q.kinds.length <= kinds.length &&
                q.kinds.every(k => kinds.includes(k)));
            if ('clock' in q) ensure(q.clock === 'speech' || q.clock === 'meeting');
            if ('state' in q) ensure(states.includes(q.state!));
            if ('certainty' in q) ensure(certainty.includes(q.certainty!));
            if ('category' in q) ensure(text(q.category!, 128));
            if ('includeStale' in q) ensure(typeof q.includeStale === 'boolean');
            break;
        }
        case 'getIssueMeetings':
            exact(p, 'access issueId', 'cursor limit period discussionOnly');
            if ('discussionOnly' in p) ensure(typeof p.discussionOnly === 'boolean');
            break;
        case 'getIssueInsightMatches':
            exact(p, 'access issueIds', 'cursor limit');
            ensure(!c.p.access.mid && Array.isArray(c.p.issueIds) && c.p.issueIds.length > 0 &&
                c.p.issueIds.length <= 500 && c.p.issueIds.every(jira));
            break;
        case 'getIssuesByMeeting': exact(p, 'access mid', 'limit cursor'); break;
        case 'deleteMeetingData': exact(p, 'mid'); break;
        case 'backup': exact(p, 'destination'); ensure(text(c.p.destination, 4096)); break;
        case 'checkIntegrity': case 'rebuildIndex': exact(p, ''); break;
    }
    if ('period' in p) {
        exact(p.period, 'fromMs toMs');
        ensure(ms(p.period!.fromMs) && ms(p.period!.toMs) && p.period!.fromMs < p.period!.toMs);
    }
    if ('cursor' in p) ensure(id(p.cursor!), 'cursor');
    if ('limit' in p) ensure(index(p.limit!) && p.limit! >= 1 && p.limit! <= 100);
}

export function validateLink(l: Link) {
    exact(l, 'link issueId verifiedKey checkedMs method');
    if (l.link === 'verified') ensure(jira(l.issueId) && text(l.verifiedKey, 128) && ms(l.checkedMs) &&
        ['direct', 'manual'].includes(l.method));
    else ensure(['candidate', 'ambiguous', 'rejected'].includes(l.link) && l.issueId === null &&
        l.verifiedKey === null && l.checkedMs === null && ['hint', 'manual'].includes(l.method));
}

export function validateFact(f: Fact) {
    ensure(kinds.includes(f.kind) && text(f.body, 4096) && certainty.includes(f.certainty) &&
        (f.state === null || states.includes(f.state)) && (f.category === null || text(f.category, 128)) &&
        (f.episodeId === null || id(f.episodeId)) &&
        (f.eventMs === null ? f.eventBasis === null : ms(f.eventMs) && text(f.eventBasis!, 512)));
}

export function validatePatch(p: Patch) {
    exact(p, 'target value');
    ensure(bytes(p) <= 32768, 'too-large');
    if (p.target === 'link') {
        validateLink(p.value);
        ensure(p.value.method === 'manual');
    } else {
        ensure(p.target === 'fact');
        exact(p.value, factKeys);
        validateFact(p.value);
    }
}

function excerpt(r: Range, quote: string, source?: Source) {
    ensure(index(r.firstChar) && index(r.endChar) && r.endChar - r.firstChar === quote.length &&
        (r.segment === null || index(r.segment)));
    if (!source) return;
    const value = r.segment === null ? source.text : source.segments[r.segment]?.text;
    ensure(typeof value === 'string' && value.slice(r.firstChar, r.endChar) === quote);
}

export function validateEvidence(e: Evidence, source?: Source) {
    exact(e, 'quote firstChar endChar segment audioId startMs endMs audioStartMs');
    ensure(text(e.quote, 1024));
    excerpt(e, e.quote, source);
    if (e.startMs === null) ensure(e.endMs === null && e.audioStartMs === null && e.audioId === null);
    else {
        ensure(e.segment !== null && index(e.startMs) && e.endMs !== null && index(e.endMs) &&
            e.endMs >= e.startMs && id(e.audioId!) && (e.audioStartMs === null ||
                ms(e.audioStartMs) && ms(e.audioStartMs + e.endMs)));
        if (source) {
            const segment = source.segments[e.segment];
            ensure(segment.startMs === e.startMs && segment.endMs === e.endMs &&
                source.audioId === e.audioId && source.audioStartMs === e.audioStartMs);
        }
    }
}

export function spoken(e: Evidence) {
    return e.audioStartMs === null || e.startMs === null ? null : e.audioStartMs + e.startMs;
}
export const spanHash = (v: string, e: Evidence) => digest('span', v, e.segment, e.firstChar, e.endChar, e.quote);
export const mentionAnchor = (v: string, m: Mention) => digest('mention',
    m.locator.channel === 'transcript' ? v : m.locator.sourceVersion, m.locator, m.spelling);

export function asFact({ kind, body, certainty, state, category, episodeId, eventMs, eventBasis }: Fact): Fact {
    return { kind, body, certainty, state, category, episodeId, eventMs, eventBasis };
}

function factFields(v: string, o: Observation) {
    const spans = o.evidence.map(e => spanHash(v, e));
    ensure(new Set(spans).size === spans.length);
    const primary = spans[0];
    return [o.kind, o.body.normalize('NFC').trim().replace(/\s+/gu, ' '), o.certainty,
    o.state, o.category, o.eventMs, o.eventBasis, primary, spans.sort()];
}
export function verifiedDedup(v: string, issueId: string, o: Observation) {
    return digest('dedup', issueId, ...factFields(v, o));
}
export function signatures(v: string, m: Mention, o: Observation) {
    const anchor = mentionAnchor(v, m);
    const fields = factFields(v, o);
    return {
        anchor: digest('observation', anchor, ...fields),
        dedup: digest('dedup', m.resolution.issueId ?? anchor, ...fields)
    };
}

function unique<T>(values: readonly T[], key: (v: T) => string) {
    const seen = new Map<string, T>();
    for (const v of values) {
        const k = key(v);
        if (seen.has(k)) ensure(digest('item', seen.get(k)) === digest('item', v), 'conflict');
        else seen.set(k, v);
    }
    return [...seen.keys()].sort().map(k => seen.get(k)!);
}

// Stable order makes repeated extraction of the same technical duplicates deterministic.
export function normalize(packet: Packet, v: string, source?: Source): Packet {
    exact(packet, 'mentions observations');
    ensure(Array.isArray(packet.mentions) && Array.isArray(packet.observations));
    ensure(packet.mentions.length <= 1000 && packet.observations.length <= 1000 && bytes(packet) <= 2097152, 'too-large');
    for (const m of packet.mentions) {
        exact(m, 'ref spelling role locator resolution');
        ensure(id(m.ref) && text(m.spelling, 256) && ['mention', 'display', 'discussion'].includes(m.role));
        validateLink(m.resolution);
        const l = m.locator;
        ensure(l && typeof l === 'object');
        if (l.channel === 'transcript') {
            exact(l, 'channel segment firstChar endChar', 'basis');
            if ('basis' in l) {
                exact(l.basis, 'match key');
                ensure(m.role === 'discussion' && text(l.basis!.key, 128) &&
                    ['explicit', 'semantic', 'screen', 'ambiguous'].includes(l.basis!.match));
            }
            if (source) ensure(m.role !== 'display');
            excerpt(l, m.spelling, source);
        } else {
            ensure(m.role !== 'discussion' && hash(l.sourceVersion));
            if (l.channel === 'summary') {
                exact(l, 'channel sourceVersion firstChar endChar');
                ensure(index(l.firstChar) && index(l.endChar) && l.endChar - l.firstChar === m.spelling.length);
                if (source) ensure(source.summary && source.summary.sourceVersion === l.sourceVersion &&
                    source.summary.text.slice(l.firstChar, l.endChar) === m.spelling);
            } else {
                exact(l, 'channel sourceVersion frameRef');
                ensure(l.channel === 'screen' && id(l.frameRef));
                if (source) ensure(m.role === 'display' && source.frames?.some(f =>
                    f.frameRef === l.frameRef && f.sourceVersion === l.sourceVersion && f.issueKey === m.spelling) &&
                    (m.resolution.link !== 'verified' || m.resolution.verifiedKey === m.spelling));
            }
        }
    }
    const mentions = unique(packet.mentions, m => m.ref);
    ensure(new Set(mentions.map(m => mentionAnchor(v, m))).size === mentions.length, 'conflict');
    const refs = new Map(mentions.map(m => [m.ref, m]));
    const dedup = new Set<string>(), anchors = new Set<string>();
    const observations: Observation[] = [];
    for (const o of packet.observations) {
        exact(o, factKeys + ' oid ref origin evidence');
        ensure(id(o.oid) && id(o.ref) && ['rule', 'model', 'manual', 'synthetic'].includes(o.origin));
        validateFact(o);
        ensure(o.episodeId === null && Array.isArray(o.evidence) && o.evidence.length >= 1 && o.evidence.length <= 8);
        for (const e of o.evidence) validateEvidence(e, source);
    }
    for (const o of unique(packet.observations, o => o.oid)) {
        const m = refs.get(o.ref);
        ensure(m?.role === 'discussion');
        const keys = signatures(v, m, o);
        if (dedup.has(keys.dedup)) continue;
        ensure(!anchors.has(keys.anchor), 'conflict');
        dedup.add(keys.dedup);
        anchors.add(keys.anchor);
        observations.push(o);
    }
    return { mentions, observations };
}
