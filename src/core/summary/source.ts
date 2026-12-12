import { createHash } from 'node:crypto';
import { validTranscript, type Transcript, type TranscriptionState } from '../transcription/state';

export const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

/** The attempt may still be running. Its outcome does not change the saved source. */
export function assessTranscript({ status, transcript }: TranscriptionState) {
    if (status === 'idle' || !transcript)
        return { error: 'Complete transcription before generating a summary.', status: 409 };
    if (!validTranscript(transcript))
        return { error: 'The saved transcript is invalid. Check the meeting files.', status: 409 };
    if (!transcript.text.trim())
        return { displayTranscript: transcript, error: 'The transcript contains no speech to summarize.', status: 400 };
    const source = summarySource(transcript);
    if (Buffer.byteLength(source) > MAX_TRANSCRIPT_BYTES)
        return { displayTranscript: transcript, error: 'The transcript is too large. Summaries support up to 8 MiB of text, including speaker turns.', status: 400 };
    return { transcript, source };
}

export function transcriptFingerprint(transcript: Transcript): string {
    return createHash('sha256').update(JSON.stringify({
        ...(transcript.provider && transcript.provider !== 'deepgram' ? { provider: transcript.provider } : {}),
        text: transcript.text, audioFileId: transcript.audioFileId, audioFile: transcript.audioFile,
        language: transcript.language, diarize: transcript.diarize, model: transcript.model, createdAt: transcript.createdAt,
        segments: transcript.segments.map(s => ({ start: s.start, end: s.end, text: s.text, speaker: s.speaker })),
    })).digest('hex');
}
/** Keep the complete text even when utterances omit words or differ in punctuation.
 * Speaker numbers are anonymous voices, never participant identities. */
export function summarySource(transcript: Transcript): string {
    if (!transcript.diarize || !transcript.segments.some(s => Number.isInteger(s.speaker)))
        return transcript.text;
    const turns = transcript.segments.map(s => `[${s.start.toFixed(2)}–${s.end.toFixed(2)}s · ${Number.isInteger(s.speaker) ? 'Speaker ' + (s.speaker! + 1) : 'Unidentified speaker'}] ${s.text}`);
    return transcript.text + '\n\nTIMED SPEAKER TURNS (additional detail from the same transcript, not a second meeting; anonymous voice numbers do not identify participants):\n' + turns.join('\n');
}
