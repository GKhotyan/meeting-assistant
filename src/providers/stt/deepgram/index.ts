import type { STTProvider, STTInput, STTResult } from '../types';
import { ProviderError } from '../../errors';
export class DeepgramProvider implements STTProvider {
    readonly id = 'deepgram';
    readonly name = 'Deepgram';
    readonly model = 'nova-3';
    readonly mayIncurCharges = true;
    readonly configurationHint = 'Save a Deepgram API key in Settings first.';
    readonly capabilities = ['batch', 'diarization', 'timestamps'] as const;
    readonly languages = ['ru', 'en', 'de', 'fr', 'es', 'it', 'pt', 'uk', 'multi'] as const;
    constructor(private settings: {
        key(): string;
    }, private transport: typeof fetch = fetch) { }
    availability() { return { configured: !!this.settings.key() }; }
    async transcribe(input: STTInput): Promise<STTResult> {
        const key = this.settings.key();
        if (!key)
            throw new ProviderError(this.id, 'configuration', 'Save a Deepgram API key in Settings first.', 400);
        const stream = input.audio;
        try {
            const query = new URLSearchParams({ model: this.model, language: input.language, smart_format: 'true', utterances: 'true' });
            if (input.diarize)
                query.set('diarize_model', 'latest');
            const response = await this.transport('https://api.deepgram.com/v1/listen?' + query, {
                method: 'POST', headers: { Authorization: 'Token ' + key, 'Content-Type': 'audio/webm', 'Content-Length': String(input.size) },
                body: stream as unknown as BodyInit, duplex: 'half', redirect: 'error', signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(660000)]) : AbortSignal.timeout(660000),
            } as RequestInit & {
                duplex: string;
            });
            if (!response.ok) {
                await response.body?.cancel();
                const message: Record<number, string> = { 400: 'Deepgram rejected the audio or transcription options.', 401: 'Deepgram did not accept the API key.', 403: 'Deepgram denied transcription access. Check key permissions.', 429: 'Deepgram request limit reached. Try again later.' };
                throw new ProviderError(this.id, 'request', message[response.status] || 'Deepgram could not transcribe this audio. Try again later.');
            }
            const reader = response.body?.getReader();
            if (!reader)
                throw Error();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            try {
                while (true) {
                    const chunk = await reader.read();
                    if (chunk.done)
                        break;
                    bytes += chunk.value.length;
                    if (bytes > 64 * 1024 * 1024)
                        throw Error();
                    chunks.push(chunk.value);
                }
            }
            finally {
                await reader.cancel();
            }
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const text = data.results?.channels?.[0]?.alternatives?.[0]?.transcript;
            if (typeof text !== 'string')
                throw Error();
            const utterances = data.results.utterances ?? [];
            if (!Array.isArray(utterances))
                throw Error();
            const segments = utterances.map(item => {
                if (!item || typeof item.start !== 'number' || !Number.isFinite(item.start) || typeof item.end !== 'number' || !Number.isFinite(item.end) || item.start < 0 || item.end < item.start || typeof item.transcript !== 'string')
                    throw Error();
                return { start: item.start, end: item.end, text: item.transcript,
                    ...(input.diarize && Number.isInteger(item.speaker) && item.speaker >= 0 ? { speaker: item.speaker } : {}) };
            });
            return { provider: this.id, model: this.model, language: input.language, createdAt: new Date().toISOString(), text, segments };
        }
        catch (error) {
            if (error instanceof ProviderError)
                throw error;
            throw new ProviderError(this.id, input.signal?.aborted || (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'response', 'Transcription failed or returned an invalid result. Check connectivity and the audio file. A failed request may still have been charged by Deepgram.');
        }
    }
}
