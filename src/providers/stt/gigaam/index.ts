import { ProviderError } from '../../errors';
import { normalizeLocalSTTOrigin, readBoundedJSON } from '../local-http';
import type { STTInput, STTProvider, STTResult, TranscriptSegment } from '../types';
import { postWebm } from './upload';

const model = 'gigaam-v3-e2e-rnnt';
const variant = 'e2e_rnnt';
const unreachable = 'Cannot reach local GigaAM-v3. Make sure gigastt is running and reachable at this address.';
const loading = 'GigaAM-v3 is loading its model. Check again when it is ready.';
const wrongModel = 'The gigastt server is running a different model. Start it with GigaAM-v3 E2E RNN-T.';
const ready = { ready: true, message: 'Local GigaAM-v3 is ready.' };

function segment(value: Partial<TranscriptSegment> | null): TranscriptSegment {
    if (!value || typeof value.text !== 'string' || typeof value.start !== 'number' || typeof value.end !== 'number'
        || !Number.isFinite(value.start) || !Number.isFinite(value.end) || value.start < 0 || value.end < value.start)
        throw Error('Invalid segment');
    return { start: value.start, end: value.end, text: value.text.trim() };
}

export class GigaAMProvider implements STTProvider {
    readonly id = 'gigaam';
    readonly name = 'GigaAM-v3 (local)';
    readonly model = model;
    readonly capabilities = ['batch', 'timestamps'] as const;
    readonly languages = ['ru'] as const;
    readonly configurationHint = 'Set the GigaAM-v3 server URL in Settings to transcribe this meeting.';

    constructor(private readonly address: () => string, private readonly transport?: typeof fetch) {}

    snapshot() {
        const origin = this.address();
        if (!origin) throw new ProviderError(this.id, 'configuration', this.configurationHint, 400);
        return { endpoint: origin + '/v1/transcribe', provider: new GigaAMProvider(() => origin, this.transport) };
    }

    availability() {
        try {
            return { configured: !!this.address() };
        } catch {
            // A damaged optional address must not hide the rest of the provider catalog.
            return { configured: false };
        }
    }

    private async readiness(origin: string, signal: AbortSignal, stopping?: AbortSignal) {
        const get = this.transport ?? fetch;
        const health = await get(origin + '/health', { redirect: 'error', signal });
        const engine = await readBoundedJSON(health, 4096);
        if (!health.ok || engine?.status !== 'ok' || typeof engine.model !== 'string') throw Error();
        if (engine.model === 'loading') return { ready: false, message: loading };
        if (engine.model !== model) return { ready: false, message: wrongModel };

        stopping?.throwIfAborted();
        const probe = await get(origin + '/ready', { redirect: 'error', signal });
        const status = await readBoundedJSON(probe, 4096);
        if (probe.ok && status?.status === 'ready') return ready;
        if (probe.status !== 503 || status?.status !== 'not_ready') throw Error();
        if (status.reason === 'initializing') return { ready: false, message: loading };
        if (status.reason === 'pool_exhausted') return { ready: false, message: 'GigaAM-v3 is busy. Check again after the current transcription finishes.' };
        return { ready: false, message: 'The GigaAM-v3 server is unavailable. Check that gigastt is running.' };
    }

    async check(address = this.address()) {
        if (!address) return { configured: false, ready: false, message: this.configurationHint };
        try {
            return { configured: true, ...await this.readiness(normalizeLocalSTTOrigin(address), AbortSignal.timeout(5000)) };
        } catch {
            return { configured: true, ready: false, message: unreachable };
        }
    }

    async transcribe(input: STTInput): Promise<STTResult> {
        const address = this.address();
        if (!address) throw new ProviderError(this.id, 'configuration', this.configurationHint, 400);
        if (input.language !== 'ru' || input.diarize)
            throw new ProviderError(this.id, 'configuration', 'GigaAM-v3 supports Russian audio without speaker identification.', 400);

        const origin = normalizeLocalSTTOrigin(address);
        const timeout = AbortSignal.timeout(11 * 60 * 1000);
        const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
        try {
            signal.throwIfAborted();
            const availability = await this.readiness(origin, AbortSignal.any([signal, AbortSignal.timeout(5000)]), input.stopping);
            input.stopping?.throwIfAborted();
            if (!availability.ready) throw new ProviderError(this.id, 'request', availability.message);
            const query = new URLSearchParams({ variant, segments: 'true', diarization: 'false' });
            const target = origin + '/v1/transcribe?' + query;
            const headers = { 'Content-Type': 'audio/webm', 'Content-Length': String(input.size) };
            const response = await (this.transport
                ? this.transport(target, { method: 'POST', redirect: 'error', signal, duplex: 'half',
                    headers, body: input.audio as unknown as BodyInit } as RequestInit & { duplex: 'half' })
                : postWebm(target, input.audio, headers, signal));
            if (!response.ok) {
                await response.body?.cancel();
                const messages: Record<number, string> = {
                    409: wrongModel,
                    413: 'The recording exceeds the upload or duration limit configured in gigastt.',
                    422: 'GigaAM-v3 could not decode or transcribe this recording.',
                    503: 'GigaAM-v3 is busy or unavailable. Check its connection in Settings.',
                    504: 'GigaAM-v3 transcription timed out on the local server.',
                };
                const message = messages[response.status] || 'GigaAM-v3 could not transcribe this recording.';
                throw new ProviderError(this.id, response.status === 504 ? 'timeout' : 'request', message);
            }
            try {
                const result = await readBoundedJSON(response, 64 * 1024 * 1024);
                if (typeof result?.text !== 'string' || !Array.isArray(result.segments)) throw Error();
                return { provider: this.id, model, modelSource: 'response', language: input.language,
                    text: result.text.trim(), segments: result.segments.map(segment), createdAt: new Date().toISOString() };
            } catch (error) {
                if (signal.aborted) throw error;
                throw new ProviderError(this.id, 'response', 'GigaAM-v3 returned an invalid or oversized transcription.');
            }
        } catch (error) {
            if (signal.aborted)
                throw new ProviderError(this.id, 'timeout', timeout.aborted ? 'GigaAM-v3 transcription timed out.' : 'GigaAM-v3 transcription was cancelled.');
            if (error instanceof ProviderError) throw error;
            throw new ProviderError(this.id, 'request', unreachable);
        }
    }
}
