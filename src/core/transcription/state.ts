export interface Transcript {
    audioFileId?: string;
    audioFile: string;
    language: string;
    detectedLanguage?: string;
    diarize: boolean;
    provider?: string;
    model: string;
    modelSource?: 'configuration' | 'response';
    createdAt: string;
    text: string;
    segments: {
        start: number;
        end: number;
        text: string;
        speaker?: number;
    }[];
}
export interface Options {
    provider?: string;
    model?: string;
    audioFileId: string;
    language: string;
    diarize: boolean;
}
export interface TranscriptionState {
    status: 'idle' | 'processing' | 'completed' | 'failed' | 'interrupted';
    options?: Options;
    mayIncurCharges?: boolean;
    startedAt?: string;
    error?: string;
    transcript?: Transcript;
}

function nonempty(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

// Older snapshots can omit the provider and identify the recording by name alone.
export function validTranscript(t: Transcript) {
    return nonempty(t.audioFile) && (t.audioFileId === undefined || nonempty(t.audioFileId)) &&
        nonempty(t.model) && (t.provider === undefined || nonempty(t.provider)) &&
        nonempty(t.language) && (t.detectedLanguage === undefined || nonempty(t.detectedLanguage)) && typeof t.diarize === 'boolean' &&
        nonempty(t.createdAt) && Number.isFinite(Date.parse(t.createdAt)) &&
        typeof t.text === 'string' && Array.isArray(t.segments) &&
        t.segments.every(s => s && Number.isFinite(s.start) && s.start >= 0 &&
            Number.isFinite(s.end) && s.end >= s.start && typeof s.text === 'string' &&
            (s.speaker === undefined || (Number.isSafeInteger(s.speaker) && s.speaker >= 0)));
}
