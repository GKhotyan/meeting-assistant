import { WorkLifecycle, untilCancelled } from '../work-lifecycle';
import type { EventSink } from '../../plugin-sdk/events';
import { createHash } from 'node:crypto';
import { createReadStream, closeSync, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonFile } from '../read-file';
import { writeJsonAtomic } from '../write-json';
import type { MeetingReader } from '../meetings/types';
import type { STTProvider, STTProviders } from '../../providers/stt/types';
import { AppError } from '../meetings/types';
import { openReadyFile } from '../recording/access';
import { validTranscript, type Options, type Transcript, type TranscriptionState } from './state';
import { assessTranscript, transcriptFingerprint } from '../summary/source';
export type { Transcript, TranscriptionState } from './state';

// Allow normalized timed segments and attempt metadata beyond the 64 MiB wire limit.
const maxBytes = 128 * 1024 * 1024;

function validAttempt(state: TranscriptionState) {
    if (!state || !['idle', 'processing', 'completed', 'failed', 'interrupted'].includes(state.status)) return false;
    const { options, startedAt, error, mayIncurCharges } = state;
    return (error === undefined || typeof error === 'string') &&
        (startedAt === undefined || (typeof startedAt === 'string' && Number.isFinite(Date.parse(startedAt)))) &&
        (mayIncurCharges === undefined || typeof mayIncurCharges === 'boolean') &&
        (options === undefined || (options && typeof options === 'object' && !Array.isArray(options) &&
            (options.provider === undefined || typeof options.provider === 'string') &&
            (options.model === undefined || typeof options.model === 'string') &&
            (options.audioFileId === undefined || typeof options.audioFileId === 'string') &&
            typeof options.language === 'string' && typeof options.diarize === 'boolean'));
}

// Read the durable attempt and any retained success without triggering restart recovery.
export function readTranscriptionFile(path: string): TranscriptionState {
    const state: TranscriptionState = readJsonFile(path, maxBytes);
    if (!validAttempt(state) || (state.status === 'idle' && state.transcript !== undefined)) throw Error();
    if (state.transcript !== undefined && (!state.transcript || !validTranscript(state.transcript))) {
        // Keep the existing unavailable card without exposing malformed data to plugins.
        if (state.status === 'completed') return { status: 'completed' };
        throw Error();
    }
    return state;
}

export class Transcriptions {
    private active = new Map<string, TranscriptionState>();
    constructor(private controller: MeetingReader, private providers: STTProviders, private defaultProvider: string, private events?: EventSink, private work = new WorkLifecycle()) { }
    private path(id: string) {
        if (!(this.controller.hasSession?.(id) ?? this.controller.getSession(id)))
            throw new AppError(404, 'Session not found');
        return join(this.controller.getSessionDirectory(id), 'transcription.json');
    }
    private save(id: string, state: TranscriptionState) {
        writeJsonAtomic(this.path(id), state, { compact: true, maxBytes, durable: state.status === 'processing' });
    }
    isRunning(id: string) { return this.active.has(id); }
    isBusy() { return this.active.size > 0; }
    hasSavedTranscript(id: string, file: { id: string; name: string }) {
        try {
            const state = this.read(id);
            if (state.status === 'processing' || this.controller.getSession(id)?.status !== 'completed')
                return false;
            const { transcript } = assessTranscript(state);
            return transcript?.audioFile === file.name &&
                (transcript.audioFileId === undefined || transcript.audioFileId === file.id);
        }
        catch { return false; }
    }
    private read(id: string): TranscriptionState {
        const path = this.path(id);
        const active = this.active.get(id);
        if (active)
            return structuredClone(active);
        try {
            return readTranscriptionFile(path);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                return { status: 'idle' };
            throw new AppError(409, 'Cannot read the saved transcription. Check the meeting files.');
        }
    }
    get(id: string): TranscriptionState {
        const state = this.read(id);
        if (!this.isRunning(id) && state.status === 'processing') {
            state.status = 'interrupted';
            state.error = state.mayIncurCharges === false
                ? 'The server restarted during transcription. Start a new transcription to try again.'
                : 'The server restarted during transcription. The provider may have processed and charged for this audio. Check before submitting again; no automatic retry was made.';
            if (!this.controller.recoveryPending?.(id)) {
                try { this.save(id, state); }
                catch { state.error += ' Could not save the interrupted status. Check storage before retrying.'; }
            }
        }
        return state;
    }
    /** Derived fields are only for display and explicit selection, never persisted. */
    details(state: TranscriptionState) {
        if (!state.transcript && state.status !== 'completed') return state;
        const input = assessTranscript(state);
        if (!input.transcript)
            return { ...state, transcript: input.displayTranscript, summaryUnavailable: input.error };
        if (state.status === 'failed' || state.status === 'interrupted')
            return { ...state, previousTranscriptHash: transcriptFingerprint(input.transcript) };
        return { ...state, sourceHash: transcriptFingerprint(input.transcript) };
    }
    displayStatus(state: TranscriptionState) {
        if (state.status === 'completed' && (!state.transcript || !validTranscript(state.transcript)))
            return { status: state.status, invalidTranscript: true };
        if ((state.status === 'failed' || state.status === 'interrupted') && assessTranscript(state).transcript)
            return { status: state.status, hasPreviousTranscript: true };
        return { status: state.status };
    }
    summary(id: string) {
        try {
            const state = this.get(id);
            return this.displayStatus(state);
        }
        catch {
            return { status: 'failed' as const };
        }
    }
    private configuration(provider: STTProvider) {
        const snapshot = provider.snapshot?.();
        return {
            provider: snapshot?.provider ?? provider, endpoint: snapshot?.endpoint,
            preferences: snapshot?.preferences ?? { language: 'ru', diarize: false },
            connectionRevision: snapshot?.connectionRevision,
        };
    }
    private audioVersion(id: string, audio: ReturnType<typeof openReadyFile>, target: ReturnType<Transcriptions['configuration']>) {
        const { dev, ino, size, mtimeMs, ctimeMs } = fstatSync(audio.fd);
        const { endpoint, provider, preferences, connectionRevision } = target;
        return createHash('sha256').update(JSON.stringify([
            id, audio.file.id, audio.file.name, dev, ino, size, mtimeMs, ctimeMs, endpoint, provider.id, provider.model,
            preferences.language, preferences.diarize, connectionRevision,
        ])).digest('hex');
    }
    form(id: string, providers: string[]) {
        const state = this.get(id);
        const files = this.controller.getSession(id)!.files.filter(file => file.kind === 'audio' && file.status === 'ready');
        const destinations = providers.flatMap(name => {
            try {
                const target = this.configuration(this.providers.get(name));
                const { endpoint, provider, preferences } = target;
                if (!endpoint || !provider.availability().configured) return [];
                return files.flatMap(file => {
                    try {
                        const audio = openReadyFile(this.controller, id, file.id);
                        try {
                            const formVersion = this.audioVersion(id, audio, target);
                            return [{ provider: name, audioFileId: file.id, endpoint, formVersion, ...preferences }];
                        } finally { closeSync(audio.fd); }
                    } catch { return []; }
                });
            } catch { return []; } // History stays readable with unavailable providers.
        });
        return { ...this.details(state), destinations };
    }
    start(id: string, raw: unknown): TranscriptionState {
        return structuredClone(this.launch(id, raw).state);
    }

    async startAutomated(id: string, input: { provider?: string; audioFileId?: string }) {
        const { state, done } = this.launch(id, input, true);
        await done;
        const { language, diarize } = state.options;
        return { status: state.status, error: state.error, language, diarize };
    }

    private launch(id: string, raw: unknown, automated = false) {
        this.work.assertOpen();
        const session = this.controller.getSession(id);
        if (!session)
            throw new AppError(404, 'Session not found');
        if (this.controller.recoveryPending?.(id))
            throw new AppError(409, 'Meeting recovery is pending. Check storage and restart the server.');
        if (this.active.size)
            throw new AppError(409, 'A transcription is already in progress. Wait for it to finish.');
        if (session.status !== 'completed')
            throw new AppError(409, 'Wait for the meeting recording to complete before transcribing it.');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new AppError(400, 'Invalid transcription options.');
        const input = raw as Partial<Options> & { formVersion?: unknown };
        // Legacy clients may still send these fields. They never select job preferences.
        if (Object.keys(raw).some(key => !['provider', 'audioFileId', 'language', 'diarize', 'formVersion'].includes(key)) ||
            (input.provider !== undefined && typeof input.provider !== 'string') ||
            (input.language !== undefined && typeof input.language !== 'string') ||
            (input.diarize !== undefined && typeof input.diarize !== 'boolean'))
            throw new AppError(400, 'Invalid transcription options.');
        const selected = this.providers.get(input.provider ?? this.defaultProvider);
        const refresh = () => new AppError(409, 'Refresh the meeting and review the audio and transcription settings again.');
        let target: ReturnType<Transcriptions['configuration']>;
        try { target = this.configuration(selected); }
        catch (error) {
            if (!automated && 'formVersion' in raw) throw refresh();
            throw error;
        }
        const { provider, endpoint, preferences } = target;
        const audioFiles = session.files.filter(file => file.kind === 'audio' && file.status === 'ready');
        const options = { provider: provider.id, model: provider.model, audioFileId: input.audioFileId ?? (audioFiles.length === 1 ? audioFiles[0].id : ''), ...preferences };
        if (!audioFiles.some(file => file.id === options.audioFileId))
            throw new AppError(400, 'Choose a finalized audio file.');
        if (!provider.availability().configured)
            throw new AppError(400, provider.configurationHint ?? 'Configure the selected transcription provider in the installation settings first.');
        const previous = this.get(id);
        if (previous.status === 'completed' && !previous.transcript)
            throw new AppError(409, 'The saved transcript is invalid. Check the meeting files.');
        const audio = openReadyFile(this.controller, id, options.audioFileId);
        if (!automated && (endpoint || 'formVersion' in raw)) {
            try {
                if (!endpoint || input.formVersion !== this.audioVersion(id, audio, target))
                    throw refresh();
            } catch (error) {
                closeSync(audio.fd);
                throw error;
            }
        }
        if (audio.size <= 0 || audio.size > 2000000000) {
            closeSync(audio.fd);
            throw new AppError(400, 'Audio must be nonempty and at most 2 GB.');
        }
        const state: TranscriptionState & { options: Options } = { status: 'processing', options,
            mayIncurCharges: provider.mayIncurCharges ?? false, startedAt: new Date().toISOString() };
        if (previous.status !== 'idle' && previous.transcript)
            state.transcript = previous.transcript;
        try {
            this.save(id, state);
        }
        catch (error) {
            closeSync(audio.fd);
            throw error;
        }
        this.active.set(id, state);
        return { state, done: this.work.track(this.run(id, audio, provider, options, state)) };
    }
    private async run(id: string, audio: ReturnType<typeof openReadyFile>, provider: STTProvider, options: Options, state: TranscriptionState) {
        const stream = createReadStream('', { fd: audio.fd, autoClose: true });
        stream.on('error', () => { });
        try {
            const signal = this.work.cancellation;
            // Abort releases the audio stream and records interruption immediately.
            // Keep the transport tracked until its own decoder and temporary files are closed.
            const request = this.work.track(provider.transcribe({
                audio: stream, size: audio.size, language: options.language, diarize: options.diarize,
                signal, stopping: this.work.stopping,
            }));
            const result = await untilCancelled(request, signal);
            const transcript: Transcript = { ...options, audioFile: audio.file.name, ...result, modelSource: (result as typeof result & {modelSource?: 'configuration' | 'response'}).modelSource };
            if (!validTranscript(transcript))
                throw new AppError(400, 'The provider returned an invalid transcript. Check the transcription service before trying again.');
            // Preserve the previous result if writing the replacement fails.
            const completed: TranscriptionState = { ...state, status: 'completed', transcript };
            try { this.save(id, completed); }
            catch { throw new AppError(409, 'Could not save the new transcript. Check storage before retrying. Provider charges may apply.'); }
            Object.assign(state, completed);
            try {
                void this.events?.dispatch({ type: 'transcript.completed', meetingId: id, occurredAt: new Date().toISOString() }).catch(() => { });
            }
            catch { }
        }
        catch (error) {
            const interrupted = this.work.stopping.aborted;
            const message = interrupted
                ? 'Transcription was interrupted during shutdown. No automatic retry was made.' +
                    (state.mayIncurCharges ? ' The provider may have processed and charged for this audio.' : '')
                : error instanceof AppError ? error.message : 'Transcription failed. Check the provider connection and the audio file.';
            const failed: TranscriptionState = { ...state, status: interrupted ? 'interrupted' : 'failed', error: message };
            Object.assign(state, failed);
            try {
                this.save(id, failed);
            }
            catch { /* Keep the durable processing marker for restart recovery. */ }
        }
        finally {
            stream.destroy();
            this.active.delete(id);
        }
    }
}
