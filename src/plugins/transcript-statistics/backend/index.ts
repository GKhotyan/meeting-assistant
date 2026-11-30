import type { Plugin, TranscriptSnapshot } from '../../../plugin-sdk';
import { manifest } from '../manifest';
export function statistics(transcript: TranscriptSnapshot | undefined) {
    if (!transcript)
        return { available: false };
    const segments = transcript.segments;
    const speakers = new Set(segments.filter(s => Number.isInteger(s.speaker) && s.speaker! >= 0).map(s => s.speaker));
    const timed = segments.filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end >= s.start);
    return { available: true, words: transcript.text.match(/\S+/gu)?.length ?? 0, segments: segments.length, speakers: speakers.size || null,
        segmentRange: timed.length ? { start: timed.reduce((v, s) => Math.min(v, s.start), Infinity), end: timed.reduce((v, s) => Math.max(v, s.end), 0) } : null,
        language: transcript.language || null, provider: transcript.provider || null, model: transcript.model || null };
}
export const transcriptStatistics: Plugin = { manifest, routes: [{ path: 'statistics', handle: (context, id) => statistics(context.transcripts.get(id)) }] };
