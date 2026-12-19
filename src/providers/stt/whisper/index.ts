import { openAsBlob } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderError } from '../../errors';
import { normalizeLocalSTTOrigin, readBoundedJSON } from '../local-http';
import type { STTInput, STTProvider, STTResult, TranscriptSegment } from '../types';
import { convertToWav } from './audio';
import { whisperLanguageCode, whisperLanguages } from './languages';

const unreachable = 'Cannot reach local Whisper. Make sure whisper-server is running and reachable at this address.';

export function normalizeWhisperOrigin(origin: string): string {
    try {
        return normalizeLocalSTTOrigin(origin);
    } catch {
        throw new Error('Whisper requires an HTTP(S) origin without credentials, a path, query or fragment.');
    }
}

type WhisperSegment = TranscriptSegment & { tokens?: unknown };

function transcriptText(text: string, segments: WhisperSegment[]) {
    // v1.8.2 output_str adds a newline after each raw segment. The original
    // strings still carry spaces, punctuation and subword continuations.
    if (!segments.length || text.trim() !== segments.map(segment => segment.text).join('\n').trim())
        return text.trim();
    return segments.map((segment, i) => {
        const previous = segments[i - 1];
        if (!previous || /\s$/u.test(previous.text) || /^\s/u.test(segment.text)) return segment.text;
        // Keep ambiguous separators in compatible-server responses without token metadata.
        const nativeBoundary = [previous, segment].every(part => Array.isArray(part.tokens) && part.tokens.length > 0);
        return nativeBoundary ? segment.text : '\n' + segment.text;
    }).join('').trim();
}

function validateTimeline(segments: WhisperSegment[], duration: number) {
    let previousEnd = 0;
    // whisper.cpp reports centisecond boundaries. Allow one tick at EOF.
    const lastTimestamp = duration + 0.01;
    for (const segment of segments) {
        if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end) ||
            segment.start < previousEnd || segment.end < segment.start || segment.end > lastTimestamp)
            throw new ProviderError('whisper', 'response', 'Local Whisper returned invalid segment timing. Check the server and try again.');
        previousEnd = segment.end;
    }
}

export class WhisperProvider implements STTProvider {
    readonly id = 'whisper';
    readonly name = 'Whisper (local)';
    readonly capabilities = ['batch', 'timestamps'] as const;
    readonly languages = whisperLanguages;
    readonly configurationHint = 'Set the Whisper server URL in Settings to transcribe this meeting.';
    readonly model = 'large-v3-turbo';
    readonly modelSource = 'configuration' as const;
    private readonly configuration: () => { address?: string; language?: string };

    constructor(origin?: string | (() => { address: string; language?: string }), private readonly transport: typeof fetch = fetch) {
        if (typeof origin === 'function') this.configuration = origin;
        else {
            const address = origin ? normalizeWhisperOrigin(origin) : undefined;
            this.configuration = () => ({ address });
        }
    }

    snapshot() {
        const { address: origin, language = 'ru' } = this.configuration();
        if (!origin) throw new ProviderError(this.id, 'configuration', this.configurationHint, 400);
        return { endpoint: origin + '/inference', provider: new WhisperProvider(origin, this.transport),
            preferences: { language, diarize: false } };
    }

    availability() {
        try {
            return { configured: !!this.configuration().address };
        } catch {
            // The Settings endpoint reports storage errors independently of the provider catalog.
            return { configured: false };
        }
    }

    async check(origin = this.configuration().address) {
        if (!origin) return { configured: false, ready: false, message: 'Enter the Whisper server address in Settings.' };
        try {
            const response = await this.transport(origin + '/health', { redirect: 'error', signal: AbortSignal.timeout(5000) });
            const data = await readBoundedJSON(response, 4096);
            if (response.status === 503 && data?.status === 'loading model')
                return { configured: true, ready: false, message: 'Whisper is loading its model. Check again when it is ready.' };
            if (!response.ok || data?.status !== 'ok') throw Error();
            return { configured: true, ready: true, message: 'Local Whisper is ready.' };
        } catch {
            return { configured: true, ready: false, message: unreachable };
        }
    }

    async transcribe(input: STTInput): Promise<STTResult & { modelSource: 'configuration' }> {
        const origin = this.configuration().address;
        if (!origin) throw new ProviderError(this.id, 'configuration', 'Configure the local Whisper server address first.', 400);
        if (!this.languages.includes(input.language) || input.diarize)
            throw new ProviderError(this.id, 'configuration', 'Choose a supported Whisper language. Speaker diarization is unavailable.', 400);

        const timeout = AbortSignal.timeout(11 * 60 * 1000);
        const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
        let directory: string | undefined;
        try {
            signal.throwIfAborted();
            directory = await mkdtemp(join(tmpdir(), 'meeting-whisper-'));
            const path = join(directory, 'audio.wav');
            input.stopping?.throwIfAborted();
            const duration = await convertToWav(input.audio, path, signal);
            const form = new FormData();
            form.set('file', await openAsBlob(path, { type: 'audio/wav' }), 'audio.wav');
            form.set('language', input.language);
            // In v1.8.2, language=auto detects and transcribes; detect_language=true stops after detection.
            form.set('detect_language', 'false');
            form.set('translate', 'false');
            form.set('response_format', 'verbose_json');
            form.set('split_on_word', 'true');
            form.set('no_context', 'true');
            input.stopping?.throwIfAborted();
            const response = await this.transport(origin + '/inference', { method: 'POST', body: form, redirect: 'error', signal })
                .catch(() => { throw new ProviderError(this.id, 'request', unreachable); });
            if (!response.ok) {
                await response.body?.cancel();
                throw new ProviderError(this.id, 'request', 'Local Whisper could not process this audio. Check its connection and model.');
            }
            try {
                const data = await readBoundedJSON(response, 64 * 1024 * 1024);
                if (typeof data?.text !== 'string' || (data.segments !== undefined && !Array.isArray(data.segments))) throw Error();
                const segments: WhisperSegment[] = data.segments ?? [];
                if (segments.some(segment => !segment || typeof segment.text !== 'string')) throw Error();
                validateTimeline(segments, duration);
                const detectedLanguage = input.language === 'auto' ? whisperLanguageCode(data.language) : undefined;
                return { provider: this.id, model: this.model, modelSource: this.modelSource, language: input.language,
                    ...(detectedLanguage && { detectedLanguage }),
                    text: transcriptText(data.text, segments),
                    segments: segments.map(({ start, end, text }) => ({ start, end, text: text.trim() })),
                    createdAt: new Date().toISOString() };
            } catch (error) {
                if (error instanceof ProviderError) throw error;
                throw new ProviderError(this.id, 'response', 'Local Whisper returned an invalid or oversized transcription.');
            }
        } catch (error) {
            if (signal.aborted) throw new ProviderError(this.id, 'timeout', timeout.aborted ? 'Local Whisper transcription timed out.' : 'Local Whisper transcription was cancelled.');
            if (error instanceof ProviderError) throw error;
            throw new ProviderError(this.id, 'request', 'Could not prepare temporary audio for local Whisper. Check available disk space and FFmpeg.');
        } finally {
            if (directory) await rm(directory, { recursive: true, force: true });
        }
    }
}
