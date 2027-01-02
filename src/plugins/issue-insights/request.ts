import type { MeetingContext } from './context';
import { systemPrompt } from './prompt';

export const requestVersion = 'issue-llm-v1';
type Limits = { contextTokens: number; outputTokens: number };
type Span = { segment: number | null; firstChar: number; endChar: number; quote: string };
export function prefix(text: string, n: number) {
    return text.slice(0, /[\uD800-\uDBFF]/.test(text.charAt(n - 1)) ? n - 1 : n);
}

// Each row can be copied back from one exact UTF-16 range. Never assign
// a neighbouring segment's timestamp to unaligned text.
function rows(c: MeetingContext) {
    const spans: Span[] = [];
    const alignment = new Map<number, [number, number]>();
    function add(text: string, segment: number | null, start = 0, end = text.length) {
        while (start < end) {
            let quote = prefix(text.slice(start, Math.min(end, start + 1024)), 1024);
            if (start + quote.length < end) {
                const space = quote.lastIndexOf(' ');
                if (space > 512) quote = quote.slice(0, space + 1);
            }
            if (quote.trim()) spans.push({ segment, firstChar: start, endChar: start + quote.length, quote });
            start += quote.length;
        }
    }
    for (const s of c.segments) add(s.text, s.index);
    const timed = spans.length;
    if (!timed) add(c.text, null);
    else if (c.segments.map(s => s.text).join(' ').trim() !== c.text.trim()) {
        // Keep unmatched runs, including corrections and a missing tail.
        // Consume equal tokens in order, at most once per occurrence.
        const positions = new Map<string, number[]>();
        const starts: number[] = [];
        let n = 0;
        for (const span of spans) {
            starts.push(n);
            for (const [word] of span.quote.matchAll(/\S+/gu)) {
                if (!positions.has(word)) positions.set(word, []);
                positions.get(word)!.push(n++);
            }
        }
        let after = -1, start = 0, row = 0;
        for (const m of c.text.matchAll(/\S+/gu)) {
            const list = positions.get(m[0]);
            if (!list) continue;
            let lo = 0, hi = list.length;
            while (lo < hi) {
                const i = (lo + hi) >>> 1;
                if (list[i] <= after) lo = i + 1;
                else hi = i;
            }
            if (lo === list.length) continue;
            after = list[lo];
            while (starts[row + 1] <= after) row++;
            const first = spans.length;
            add(c.text, null, start, m.index!);
            for (let i = first; i < spans.length; i++) alignment.set(i, [row, after - starts[row]]);
            start = m.index! + m[0].length;
        }
        add(c.text, null, start);
    }
    return { spans, timed, alignment };
}

// Approximation for mixed-language text. Reserve extra for numeric IDs,
// punctuation, non-Latin scripts and tokenizer variation.
export function estimate(text: string) {
    let count = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0)!;
        count += /[a-z ]/i.test(ch) ? 0.3 : code < 128 ? 0.7 :
            code >= 1024 && code < 1280 ? 0.6 : code > 65535 ? 4 : 2;
    }
    return Math.ceil(count * 1.2);
}

export function prepareRequest(c: MeetingContext, limits: Limits) {
    const { spans, timed, alignment } = rows(c);
    const speech = spans.map(({ segment, quote }, i) => {
        if (alignment.has(i)) return [i, quote, ...alignment.get(i)!];
        const speaker = segment === null ? undefined : c.segments[segment].speaker;
        return speaker === undefined ? [i, quote] : [i, quote, speaker];
    });
    const candidates = new Map<string, MeetingContext['issues'][number]>();
    const mentions: Record<string, number[]> = {}, screen: Record<string, number[][]> = {};
    const byKey = new Map<string, string>();
    const excluded = c.issues.filter(i => !i.candidateIds.length).length;
    const identities = new Map<string, string>();
    for (const issue of c.issues) {
        if (!issue.candidateIds.length) continue;
        const identity = issue.candidateIds.length === 1 ? issue.candidateIds[0] : issue.key;
        const id = identities.get(identity) ?? 'i' + (candidates.size + 1);
        identities.set(identity, id);
        const prior = candidates.get(id);
        candidates.set(id, prior ? {
            ...prior, jira: [...prior.jira, ...issue.jira], additional: prior.additional ?? issue.additional,
            speechRefs: [...prior.speechRefs, ...issue.speechRefs], displayRefs: [...prior.displayRefs, ...issue.displayRefs],
        } : issue);
        byKey.set(issue.key, id);
    }
    const references = new Map<string, Set<number>>();
    const indexes = new Map<number | null, number[]>();
    spans.forEach((s, i) => {
        if (!indexes.has(s.segment)) indexes.set(s.segment, []);
        indexes.get(s.segment)!.push(i);
    });
    for (const m of c.mentions) {
        const id = byKey.get(m.key);
        const key = id ? candidates.get(id)!.key : m.key;
        const found = references.get(key) ?? new Set<number>();
        references.set(key, found);
        function locate(segment: number | null, range: { firstChar: number; endChar: number }) {
            const rows = indexes.get(segment) ?? [];
            let lo = 0, hi = rows.length;
            while (lo < hi) {
                const i = (hi + lo) >>> 1;
                if (spans[rows[i]].endChar <= range.firstChar) lo = i + 1;
                else hi = i;
            }
            for (let j = lo; j < rows.length && spans[rows[j]].firstChar < range.endChar; j++) found.add(rows[j]);
        }
        if (m.fullText) locate(null, m.fullText);
        for (const part of m.parts) locate(part.segment, part);
    }
    for (const [key, refs] of references) {
        const id = byKey.get(key);
        if (id && refs.size) mentions[id] = [...refs];
    }
    for (const d of c.displays) {
        const id = byKey.get(d.issueKey);
        if (!id) continue;
        const intervals = screen[id] ??= [];
        const refs: number[] = [];
        if (d.startMs !== null && d.endMs !== null) for (let i = 0; i < timed; i++) {
            const s = c.segments[spans[i].segment!];
            if (d.startMs < Math.max(s.startMs + 1, s.endMs) && Math.max(d.startMs + 1, d.endMs) > s.startMs) refs.push(i);
        }
        const previous = intervals.at(-1);
        if (!previous || previous.length !== refs.length || refs.some((v, i) => previous[i] !== v)) intervals.push(refs);
    }
    const alternate = timed && timed < speech.length ? speech.splice(timed) : undefined;
    const reserve = limits.outputTokens + 2048;
    for (const cap of [1600, 400, 0]) {
        let shortened = false;
        const issues = Array.from(candidates, ([id, item]) => {
            const detail = item.jira[0] ?? item.additional;
            const source = item.jira.find(j => j.description) ?? item.additional ?? detail;
            const max = item.displayRefs.length || item.speechRefs.length ? cap : Math.min(cap, 700);
            const description = prefix(source?.description ?? '', max);
            shortened ||= !!source?.descriptionTruncated || (source?.description.length ?? 0) > description.length;
            return { id, key: item.key, title: detail?.summary, status: detail?.status ?? undefined,
                type: item.additional?.type, description: description || undefined };
        });
        const descriptions = new Map<string, string>();
        const cards = issues.map(card => {
            const { description, ...fields } = card;
            if (!description || description === fields.title) return fields;
            const sameDescriptionAs = descriptions.get(description);
            if (sameDescriptionAs) return { ...fields, sameDescriptionAs };
            descriptions.set(description, card.id);
            return card;
        });
        const content = JSON.stringify({ issues: cards, mentions, screen, speech, alternate });
        const messages = [{ role: 'system' as const, content: systemPrompt }, { role: 'user' as const, content }];
        const tokens = estimate(JSON.stringify(messages)) + 64;
        const fits = tokens + reserve <= limits.contextTokens;
        if (!fits && cap) continue;
        const state = !spans.length ? 'no-transcript' : !issues.length ? 'no-candidates' : !fits ? 'over-budget' : 'ready';
        return { messages, spans, candidates, references, screen, issues, info: {
            state, candidates: issues.length, excluded, segments: spans.length, alternate: alternate?.length ?? 0,
            approximateInputTokens: tokens, outputReserve: limits.outputTokens, contextLimit: limits.contextTokens,
            shortened, descriptionLimit: cap, screen: Object.keys(screen).length, mentions: Object.keys(mentions).length,
            additional: c.additional?.coverage, jira: c.issues.some(i => i.jira.length), screenCoverage: c.screen &&
                { processed: c.screen.processed, total: c.screen.total },
        } };
    }
    throw Error('Missing request budget');
}
export type Prepared = ReturnType<typeof prepareRequest>;
