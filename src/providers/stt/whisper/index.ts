import { openAsBlob } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderError } from '../../errors';
import { normalizeLocalSTTOrigin, readBoundedJSON } from '../local-http';
import type { STTInput, STTProvider, STTResult, TranscriptSegment } from '../types';
import { convertToWav } from './audio';

const unreachable = 'Cannot reach local Whisper. Make sure whisper-server is running and reachable at this address.';

export function normalizeWhisperOrigin(origin: string): string {
    try {
        return normalizeLocalSTTOrigin(origin);
    } catch {
        throw new Error('Whisper requires an HTTP(S) origin without credentials, a path, query or fragment.');
    }
}

function segment(value: Partial<TranscriptSegment> | null): TranscriptSegment {
    if (!value || typeof value.text !== 'string' || typeof value.start !== 'number' || typeof value.end !== 'number'
        || !Number.isFinite(value.start) || !Number.isFinite(value.end) || value.start < 0 || value.end < value.start) throw Error();
    return { start: value.start, end: value.end, text: value.text.trim() };
}

export class WhisperProvider implements STTProvider {
    readonly id = 'whisper';
    readonly name = 'Whisper (local)';
    readonly capabilities = ['batch', 'timestamps'] as const;
    readonly languages = ['ru'] as const;
    readonly configurationHint = 'Set the Whisper server URL in Settings to transcribe this meeting.';
    readonly model = 'large-v3-turbo';
    readonly modelSource = 'configuration' as const;
    private readonly origin: () => string | undefined;

    constructor(origin?: string | (() => string | undefined), private readonly transport: typeof fetch = fetch) {
        if (typeof origin === 'function') this.origin = origin;
        else {
            const fixedOrigin = origin ? normalizeWhisperOrigin(origin) : undefined;
            this.origin = () => fixedOrigin;
        }
    }

    availability() {
        try {
            return { configured: !!this.origin() };
        } catch {
            // The Settings endpoint reports storage errors independently of the provider catalog.
            return { configured: false };
        }
    }

    async check(origin = this.origin()) {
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
        const origin = this.origin();
        if (!origin) throw new ProviderError(this.id, 'configuration', 'Configure the local Whisper server address first.', 400);
        if (input.language !== 'ru' || input.diarize)
            throw new ProviderError(this.id, 'configuration', 'Local Whisper supports Russian audio without speaker identification.', 400);

        const timeout = AbortSignal.timeout(11 * 60 * 1000);
        const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
        let directory: string | undefined;
        try {
            signal.throwIfAborted();
            directory = await mkdtemp(join(tmpdir(), 'meeting-whisper-'));
            const path = join(directory, 'audio.wav');
            await convertToWav(input.audio, path, signal);
            const form = new FormData();
            form.set('file', await openAsBlob(path, { type: 'audio/wav' }), 'audio.wav');
            form.set('language', input.language);
            form.set('response_format', 'verbose_json');
            const response = await this.transport(origin + '/inference', { method: 'POST', body: form, redirect: 'error', signal })
                .catch(() => { throw new ProviderError(this.id, 'request', unreachable); });
            if (!response.ok) {
                await response.body?.cancel();
                throw new ProviderError(this.id, 'request', 'Local Whisper could not process this audio. Check its connection and model.');
            }
            try {
                const data = await readBoundedJSON(response, 64 * 1024 * 1024);
                if (typeof data?.text !== 'string' || !Array.isArray(data.segments)) throw Error();
                return { provider: this.id, model: this.model, modelSource: this.modelSource, language: input.language,
                    text: data.text.trim(), segments: data.segments.map(segment), createdAt: new Date().toISOString() };
            } catch {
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
