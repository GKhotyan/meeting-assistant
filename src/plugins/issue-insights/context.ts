import { speechMentions, type Recognize, type Segment, type SpeechMention } from './mentions';

export const contextAlgorithm = 'issue-context-v1';

type Frame = {
    frameRef: string; sourceVersion: string; issueKey: string;
    capturedAtMs?: number; endCaptureMs?: number; audioOffsetMs?: number;
};
type JiraDetail = {
    identity?: { id: string; checkedMs: number };
    source: 'transcript' | 'ai-screen-analysis'; key: string; summary: string; status: string | null;
    description: string; descriptionTruncated?: boolean;
};
export type ContextSource = {
    additional?: {
        sourceVersion: string; origin: 'start' | 'manual'; mode: 'jql' | 'statuses'; receivedAt: string;
        coverage: 'Partial' | 'Completed';
        issues: readonly {
            id: string; key: string; summary: string; description: string; descriptionTruncated?: true;
            statusId: string; status: string; type: string; updatedAt?: string;
        }[];
    };
    text: string; segments: readonly Segment[]; audioId: string | null; audioStartMs: number | null;
    screen?: { processed: number; total: number; sourceVersion: string };
    frames?: readonly Frame[]; jira?: readonly JiraDetail[];
};
type Display = Frame & {
    channel: 'ai-screen-analysis'; ref: string; startMs: number | null; endMs: number | null;
    timing: 'capture' | 'offset' | 'unknown'; estimatedEnd: boolean;
};
type Relation = { speechRef: string; displayRef: string; kind: 'agreement' | 'conflict' };
type Fragment = {
    ref: string; key: string; speechRefs: string[];
} & ({ basis: 'segments'; firstSegment: number; lastSegment: number; startMs: number; endMs: number } |
    { basis: 'text'; firstChar: number; endChar: number; text: string });
type Candidate = {
    key: string; candidateIds: string[]; speechRefs: string[]; displayRefs: string[];
    additional?: NonNullable<ContextSource['additional']>['issues'][number];
    fragmentRefs: string[]; jira: JiraDetail[];
};
export type MeetingContext = {
    meetingId: string; createdMs: number; projectKey: string;
    versions: {
        algorithm: typeof contextAlgorithm; transcript: string; sources: string; analytics: string; fingerprint: string;
    };
    audioId: string | null; audioStartMs: number | null;
    text: string;
    additional?: Omit<NonNullable<ContextSource['additional']>, 'issues'>;
    screen?: ContextSource['screen'];
    mentions: SpeechMention[]; ambiguous: ReturnType<typeof speechMentions>['ambiguous'];
    displays: Display[]; relations: Relation[]; fragments: Fragment[];
    segments: (Segment & { index: number })[]; issues: Candidate[];
};

function display(frame: Frame, anchor: number | null): Display {
    const { capturedAtMs, audioOffsetMs, endCaptureMs } = frame;
    const relative = capturedAtMs !== undefined && anchor !== null ? capturedAtMs - anchor : undefined;
    const timing = relative !== undefined ? 'capture' : audioOffsetMs !== undefined ? 'offset' : 'unknown';
    const startMs = relative ?? audioOffsetMs ?? null;
    const duration = capturedAtMs !== undefined && endCaptureMs !== undefined ? endCaptureMs - capturedAtMs : 0;
    return {
        ...frame, channel: 'ai-screen-analysis', ref: 'frame-' + frame.frameRef,
        startMs, endMs: startMs === null ? null : startMs + duration, timing, estimatedEnd: duration > 0,
    };
}

// Compare the actual mention turn, never the surrounding context window.
// Intervals are half open. A capture without a known end is a point.
function correlate(mentions: SpeechMention[], displays: Display[]) {
    const timed = displays.filter(d => d.startMs !== null).sort((a, b) => a.startMs! - b.startMs!);
    const maxDuration = timed.reduce((max, d) => Math.max(max, d.endMs! - d.startMs!), 0);
    const relations: Relation[] = [];
    for (const { startMs, endMs, key, ref } of mentions) {
        if (startMs === null || endMs === null) continue;
        let lo = 0, hi = timed.length;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (timed[mid].startMs! < startMs - maxDuration) lo = mid + 1;
            else hi = mid;
        }
        for (let i = lo; i < timed.length; i++) {
            const d = timed[i];
            if (d.startMs! >= Math.max(endMs, startMs + 1)) break;
            if (Math.max(d.endMs!, d.startMs! + 1) <= startMs) continue;
            relations.push({ speechRef: ref, displayRef: d.ref, kind: key === d.issueKey ? 'agreement' : 'conflict' });
        }
    }
    return relations;
}

function adjacent(a: Segment, b: Segment) {
    return a.startMs <= b.startMs && a.endMs <= b.endMs && b.startMs - a.endMs <= 10000;
}

function fragmentsFor(mentions: SpeechMention[], { text, segments }: ContextSource) {
    const fragments: Fragment[] = [];
    const previous = new Map<string, Fragment>();
    const ordered = [...mentions].sort((a, b) => (a.parts[0]?.segment ?? Infinity) - (b.parts[0]?.segment ?? Infinity));
    for (const m of ordered) {
        const { key } = m;
        const prior = previous.get(key);
        const base = { ref: 'fragment-' + fragments.length, key, speechRefs: [m.ref] };
        let fragment: Fragment;
        if (m.startMs !== null && m.endMs !== null) {
            let first = m.parts[0].segment, last = m.parts.at(-1)!.segment;
            for (let n = 0; n < 2 && first > 0 && adjacent(segments[first - 1], segments[first]) &&
                m.startMs - segments[first - 1].startMs <= 30000; n++) first--;
            for (let n = 0; n < 2 && last + 1 < segments.length && adjacent(segments[last], segments[last + 1]) &&
                segments[last + 1].endMs - m.endMs <= 30000; n++) last++;
            const endMs = segments[last].endMs;
            if (prior?.basis === 'segments' && first <= prior.lastSegment && endMs - prior.startMs <= 90000) {
                prior.lastSegment = Math.max(last, prior.lastSegment);
                prior.endMs = Math.max(endMs, prior.endMs);
                prior.speechRefs.push(m.ref);
                continue;
            }
            fragment = { ...base, basis: 'segments', firstSegment: first, lastSegment: last, startMs: segments[first].startMs, endMs };
        } else if (m.fullText) {
            let firstChar = Math.max(0, m.fullText.firstChar - 160);
            let endChar = Math.min(text.length, m.fullText.endChar + 160);
            if (/[\uDC00-\uDFFF]/.test(text.charAt(firstChar))) firstChar--;
            if (/[\uD800-\uDBFF]/.test(text.charAt(endChar - 1))) endChar++;
            if (prior?.basis === 'text' && firstChar <= prior.endChar && endChar - prior.firstChar <= 800) {
                prior.endChar = Math.max(endChar, prior.endChar);
                prior.text = text.slice(prior.firstChar, prior.endChar);
                prior.speechRefs.push(m.ref);
                continue;
            }
            fragment = { ...base, basis: 'text', firstChar, endChar, text: text.slice(firstChar, endChar) };
        } else continue;
        previous.set(key, fragment);
        fragments.push(fragment);
    }
    return fragments;
}

type Metadata = Pick<MeetingContext, 'meetingId' | 'createdMs' | 'projectKey' | 'versions'>;
export function buildMeetingContext(metadata: Metadata, source: ContextSource, recognize: Recognize,
    permitted: ReadonlyMap<string, string>): MeetingContext {
    const { mentions, ambiguous } = speechMentions(source.text, source.segments, metadata.projectKey, recognize);
    const displays = (source.frames ?? []).map(f => display(f, source.audioStartMs))
        .sort((a, b) => Number(a.frameRef) - Number(b.frameRef));
    const fragments = fragmentsFor(mentions, source);
    const issues = new Map<string, Candidate>();
    function candidate(key: string) {
        if (!issues.has(key)) issues.set(key, {
            key, candidateIds: [], speechRefs: [], displayRefs: [], fragmentRefs: [], jira: [],
        });
        return issues.get(key)!;
    }
    for (const m of mentions) candidate(m.key).speechRefs.push(m.ref);
    for (const d of displays) candidate(d.issueKey).displayRefs.push(d.ref);
    for (const issue of source.additional?.issues ?? []) candidate(issue.key).additional = issue;
    for (const [id, key] of permitted) issues.get(key)?.candidateIds.push(id);
    for (const detail of source.jira ?? []) issues.get(detail.key)?.jira.push(detail);
    for (const item of issues.values()) {
        // Meeting-local proof authorizes this extraction only. Never extend the analytics grant.
        const ids = new Set(item.jira.flatMap(detail => detail.identity ? [detail.identity.id] : []));
        if (ids.size === 1 && !item.candidateIds.length && !item.additional) item.candidateIds.push([...ids][0]);
        const id = item.additional?.id;
        if (id && !item.candidateIds.includes(id)) item.candidateIds.push(id);
    }
    for (const f of fragments) candidate(f.key).fragmentRefs.push(f.ref);
    const segments = source.segments.map((segment, index) => ({ index, ...segment }));
    let additional: MeetingContext['additional'];
    if (source.additional) {
        const { issues: rows, ...metadata } = source.additional;
        additional = metadata;
    }
    return {
        ...metadata, text: source.text, ...(additional && { additional }),
        audioId: source.audioId, audioStartMs: source.audioStartMs, screen: source.screen,
        mentions, ambiguous, displays, relations: correlate(mentions, displays),
        fragments, segments, issues: [...issues.values()],
    };
}
