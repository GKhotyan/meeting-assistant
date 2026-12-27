export type Segment = { text: string; startMs: number; endMs: number; speaker?: number };
type Range = { firstChar: number; endChar: number };
type Hit = Range & { spelling: string; key: string; method: 'explicit' | 'project' | 'cue' | 'spelled' };
export type Recognize = (text: string, project: string) => Iterable<Hit>;
type Part = Range & { segment: number; quote: string };
export type SpeechMention = {
    ref: string; channel: 'transcript'; key: string; method: Hit['method']; spelling: string;
    fullText: Range | null; parts: Part[]; startMs: number | null; endMs: number | null;
};

function group<T extends { key: string }>(hits: Iterable<T>) {
    const groups = new Map<string, T[]>();
    for (const hit of hits) {
        const list = groups.get(hit.key) ?? [];
        list.push(hit);
        groups.set(hit.key, list);
    }
    return groups;
}

// Scan adjacent turns together, retaining a reversible map to the original
// segment strings. A hard break prevents joining unrelated turns across a pause.
function* segmentHits(segments: readonly Segment[], project: string, recognize: Recognize) {
    const starts: number[] = [], chunks: string[] = [];
    let length = 0;
    for (const [i, s] of segments.entries()) {
        if (i) {
            const previous = segments[i - 1];
            const adjacent = s.startMs >= previous.startMs && s.startMs - previous.endMs <= 2500 &&
                (s.speaker === undefined || previous.speaker === undefined || s.speaker === previous.speaker);
            chunks.push(adjacent ? ' ' : '\n');
            length++;
        }
        starts.push(length);
        chunks.push(s.text);
        length += s.text.length;
    }
    let i = 0;
    for (const hit of recognize(chunks.join(''), project)) {
        while (starts[i + 1] <= hit.firstChar) i++;
        const parts: Part[] = [];
        for (let j = i; j < segments.length && starts[j] < hit.endChar; j++) {
            const firstChar = Math.max(0, hit.firstChar - starts[j]);
            const endChar = Math.min(segments[j].text.length, hit.endChar - starts[j]);
            if (firstChar < endChar) parts.push({
                segment: j, firstChar, endChar, quote: segments[j].text.slice(firstChar, endChar),
            });
        }
        yield { ...hit, parts };
    }
}

export function speechMentions(text: string, segments: readonly Segment[], project: string, recognize: Recognize) {
    const textHits = [...recognize(text, project)];
    const turnsByTime = [...segmentHits(segments, project, recognize)];
    const full = group(textHits);
    const timed = group(turnsByTime);
    // Compare the shared subsequences before pairing by occurrence number.
    // Even identical counts cannot justify linking reordered turns to the text.
    const comparable = ({ key }: Hit) => full.get(key)?.length === timed.get(key)?.length;
    const shared = turnsByTime.filter(comparable);
    const reordered = new Set<string>();
    for (const [i, hit] of textHits.filter(comparable).entries()) {
        if (hit.key !== shared[i].key) {
            reordered.add(hit.key);
            reordered.add(shared[i].key);
        }
    }
    const mentions: SpeechMention[] = [];
    const ambiguous: { key: string; textRanges: Range[]; segmentRanges: Part[][] }[] = [];
    for (const key of new Set([...full.keys(), ...timed.keys()])) {
        const records = full.get(key) ?? [], turns = timed.get(key) ?? [];
        // Never guess which repetition is missing. Keep both coordinate sets
        // for inspection and use the more complete representation once.
        const mismatch = records.length !== turns.length || reordered.has(key);
        if (mismatch && records.length && turns.length) ambiguous.push({
            key, textRanges: records.map(({ firstChar, endChar }) => ({ firstChar, endChar })),
            segmentRanges: turns.map(t => t.parts),
        });
        for (let i = 0; i < Math.max(records.length, turns.length); i++) {
            const record = records.length >= turns.length ? records[i] : undefined;
            const turn = turns.length > records.length || !mismatch ? turns[i] : undefined;
            const { spelling, method } = record ?? turn!;
            const parts = turn?.parts ?? [];
            const first = parts.length ? segments[parts[0].segment] : undefined;
            const last = parts.length ? segments[parts[parts.length - 1].segment] : undefined;
            const valid = first && last && Number.isSafeInteger(first.startMs) && Number.isSafeInteger(last.endMs) &&
                first.startMs >= 0 && last.endMs >= first.startMs;
            mentions.push({
                ref: '', channel: 'transcript', key, spelling, method, parts,
                fullText: record ? { firstChar: record.firstChar, endChar: record.endChar } : null,
                startMs: valid ? first.startMs : null, endMs: valid ? last.endMs : null,
            });
        }
    }
    mentions.sort((a, b) => {
        if (a.fullText && b.fullText) return a.fullText.firstChar - b.fullText.firstChar;
        if (a.fullText || b.fullText) return a.fullText ? -1 : 1;
        return a.parts[0].segment - b.parts[0].segment || a.parts[0].firstChar - b.parts[0].firstChar;
    });
    mentions.forEach((m, i) => { m.ref = 'speech-' + i; });
    return { mentions, ambiguous };
}
