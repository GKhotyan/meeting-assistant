import type { EventSink } from '../../plugin-sdk/events';
import { constants, createReadStream, closeSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MeetingReader } from '../meetings/types';
import type { STTProviders } from '../../providers/stt/types';
import { AppError } from '../meetings/types';
import { openReadyFile } from '../recording/access';
export interface Transcript {
    audioFileId: string;
    audioFile: string;
    language: string;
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
interface Options {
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
export class Transcriptions {
    private active = new Map<string, TranscriptionState>();
    constructor(private controller: MeetingReader, private providers: STTProviders, private defaultProvider: string, private events?: EventSink) { }
    private path(id: string) {
        if (!this.controller.getSession(id))
            throw new AppError(404, 'Session not found');
        return join(this.controller.getSessionDirectory(id), 'transcription.json');
    }
    private save(id: string, state: TranscriptionState) {
        const path = this.path(id), temporary = path + '.' + randomUUID() + '.tmp';
        writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        renameSync(temporary, path);
    }
    isRunning(id: string) { return this.active.has(id); }
    isBusy() { return this.active.size > 0; }
    hasSavedTranscript(id: string, file: { id: string; name: string }) {
        try {
            const transcript = this.read(id).transcript;
            return !!transcript?.text?.trim() && (transcript.audioFileId ? transcript.audioFileId === file.id : transcript.audioFile === file.name);
        }
        catch { return false; }
    }
    private read(id: string): TranscriptionState {
        const path = this.path(id);
        const active = this.active.get(id);
        if (active)
            return structuredClone(active);
        let fd: number | undefined;
        let state: TranscriptionState;
        try {
            fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            state = JSON.parse(readFileSync(fd, 'utf8'));
            if (!state || !['idle', 'processing', 'completed', 'failed', 'interrupted'].includes(state.status))
                throw Error();
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                return { status: 'idle' };
            throw new AppError(409, 'Cannot read the saved transcription. Check the meeting files.');
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
        return state;
    }
    get(id: string): TranscriptionState {
        const state = this.read(id);
        if (!this.isRunning(id) && state.status === 'processing') {
            state.status = 'interrupted';
            state.error = state.mayIncurCharges === false
                ? 'The server restarted during transcription. Start a new transcription to try again.'
                : 'The server restarted during transcription. The provider may have processed and charged for this audio. Check before submitting again; no automatic retry was made.';
            this.save(id, state);
        }
        return state;
    }
    summary(id: string) {
        try {
            return { status: this.get(id).status };
        }
        catch {
            return { status: 'failed' as const };
        }
    }
    start(id: string, raw: unknown): TranscriptionState {
        const session = this.controller.getSession(id);
        if (!session)
            throw new AppError(404, 'Session not found');
        if (this.active.size)
            throw new AppError(409, 'A transcription is already in progress. Wait for it to finish.');
        if (session.status !== 'completed')
            throw new AppError(409, 'Wait for the meeting recording to complete before transcribing it.');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new AppError(400, 'Invalid transcription options.');
        const input = raw as Partial<Options>;
        if (Object.keys(raw).some(key => !['provider', 'audioFileId', 'language', 'diarize'].includes(key)) ||
            (input.provider !== undefined && typeof input.provider !== 'string'))
            throw new AppError(400, 'Invalid transcription options.');
        const provider = this.providers.get(input.provider ?? this.defaultProvider);
        const audioFiles = session.files.filter(file => file.kind === 'audio' && file.status === 'ready');
        const options = { provider: provider.id, model: provider.model, audioFileId: input.audioFileId ?? (audioFiles.length === 1 ? audioFiles[0].id : ''), language: input.language ?? 'ru', diarize: input.diarize ?? false };
        if (typeof options.language !== 'string' || (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(options.language) || (provider.languages && !provider.languages.includes(options.language))) || typeof options.diarize !== 'boolean' || (options.diarize && !provider.capabilities.includes('diarization')) || typeof options.audioFileId !== 'string')
            throw new AppError(400, 'Choose a supported language, audio file and diarization setting.');
        if (!audioFiles.some(file => file.id === options.audioFileId))
            throw new AppError(400, 'Choose a finalized audio file.');
        if (!provider.availability().configured)
            throw new AppError(400, provider.configurationHint ?? 'Configure the selected transcription provider in the installation settings first.');
        const previous = this.get(id);
        const audio = openReadyFile(this.controller, id, options.audioFileId);
        if (audio.size <= 0 || audio.size > 2000000000) {
            closeSync(audio.fd);
            throw new AppError(400, 'Audio must be nonempty and at most 2 GB.');
        }
        const state: TranscriptionState = { status: 'processing', options, mayIncurCharges: provider.mayIncurCharges ?? false, startedAt: new Date().toISOString(), ...(previous.transcript ? { transcript: previous.transcript } : {}) };
        try {
            this.save(id, state);
        }
        catch (error) {
            closeSync(audio.fd);
            throw error;
        }
        this.active.set(id, state);
        void this.run(id, audio, provider, options, state);
        return structuredClone(state);
    }
    private async run(id: string, audio: ReturnType<typeof openReadyFile>, provider: import('../../providers/stt/types').STTProvider, options: Options, state: TranscriptionState) {
        const stream = createReadStream('', { fd: audio.fd, autoClose: true });
        stream.on('error', () => { });
        try {
            const result = await provider.transcribe({ audio: stream, size: audio.size, language: options.language, diarize: options.diarize });
            const transcript: Transcript = { ...options, audioFile: audio.file.name, ...result, modelSource: (result as typeof result & {modelSource?: 'configuration' | 'response'}).modelSource };
            // Preserve the previous result if writing the replacement fails.
            const completed: TranscriptionState = { ...state, status: 'completed', transcript };
            this.save(id, completed);
            Object.assign(state, completed);
            try {
                void this.events?.dispatch({ type: 'transcript.completed', meetingId: id, occurredAt: new Date().toISOString() }).catch(() => { });
            }
            catch { }
        }
        catch (error) {
            const failed: TranscriptionState = { ...state, status: 'failed', error: error instanceof AppError ? error.message : 'Transcription failed. Check the provider connection and the audio file.' };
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
