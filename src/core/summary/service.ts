import type { EventSink, SummaryExtensions, ContextFragment, SummaryContext } from '../../plugin-sdk';
import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { MeetingReader } from '../meetings/types';
import { AppError } from '../meetings/types';
import type { AIProvider, LLMProvider } from '../../providers/llm/types';
export interface SummarySettings {
    metadata(): {
        provider: AIProvider;
        providers: Record<AIProvider, {
            model: string;
            effort: string;
            name?: string;
        }>;
    };
    key?(provider: AIProvider): string;
}
import type { Transcript, Transcriptions } from '../transcription/service';
import { generateSummary, type GeneratedSummary, type SummaryProgress } from './generate';
import type { LLMProviders } from '../../providers/llm/types';
import { resolveInstructions, type SummaryInstructions, type SummarySchedule } from './instructions';
import { isSummaryRecord, summaryText } from './saved-summary';
import { selectTranscriptTiming } from './context';
import { assessTranscript, transcriptFingerprint } from './source';
export { summarySource, transcriptFingerprint } from './source';

const summaryStatuses = ['idle', 'processing', 'completed', 'failed', 'interrupted'];

function isSavedTextResult(result: unknown): boolean {
    return isSummaryRecord(result) &&
        typeof result.text === 'string' && !!result.text.trim() &&
        typeof result.provider === 'string' && typeof result.model === 'string' &&
        typeof result.prompt === 'string' && typeof result.createdAt === 'string' &&
        typeof result.transcriptHash === 'string';
}

export function summaryConnectionRevision(provider: LLMProvider, model: string, effort: string) {
    const target = provider.destination;
    if (!target) return;
    return createHash('sha256').update(JSON.stringify([
        provider.id, target.endpoint, target.revision, model, effort,
    ])).digest('hex');
}

interface Provenance {
    connectionRevision?: string;
    provider: AIProvider;
    providerName?: string;
    model: string;
    effort: string;
    prompt: string;
    promptSource: 'custom' | 'default';
    additionalContext?: ContextFragment[];
    transcriptHash: string;
    transcriptCreatedAt: string;
    audioFile: string;
    promptOrigin?: SummaryInstructions['promptOrigin'];
    scheduleId?: string;
    scheduleName?: string;
}
export interface SummaryResult extends GeneratedSummary, Provenance {
    createdAt: string;
}
export interface SummaryState {
    status: 'idle' | 'processing' | 'completed' | 'failed' | 'interrupted';
    startedAt?: string;
    job?: Provenance;
    progress?: SummaryProgress;
    error?: string;
    result?: SummaryResult;
    stale?: boolean;
    instructions?: SummaryInstructions;
    instructionsChanged?: boolean;
}
export class SavedSummaryReadError extends AppError {
    constructor() { super(409, 'Cannot read the saved summary. Check the meeting files.'); }
}
export class Summaries {
    private active = new Map<string, SummaryState>();
    constructor(private controller: MeetingReader, private transcriptions: Pick<Transcriptions, 'get'>, private ai: SummarySettings, private providers: LLMProviders, private schedules: () => SummarySchedule[] = () => [], private extensions?: EventSink & SummaryExtensions) { }
    private path(id: string) {
        if (!(this.controller.hasSession?.(id) ?? this.controller.getSession(id)))
            throw new AppError(404, 'Session not found');
        return join(this.controller.getSessionDirectory(id), 'summary.json');
    }
    private save(id: string, state: SummaryState) {
        const path = this.path(id), temporary = path + '.' + randomUUID() + '.tmp';
        try {
            writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            renameSync(temporary, path);
        }
        finally {
            try {
                unlinkSync(temporary);
            }
            catch { /* Renamed or never created. */ }
        }
    }
    private readSaved(path: string): Record<string, unknown> | undefined {
        let fd: number | undefined;
        try {
            fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > 3 * 1024 * 1024)
                throw Error();
            const saved: unknown = JSON.parse(readFileSync(fd, 'utf8'));
            if (!isSummaryRecord(saved))
                throw Error();
            return saved;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw new SavedSummaryReadError();
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    /** Read without recovering jobs. Undefined means absent. Null means unusable content. */
    private readSavedContent(id: string) {
        const saved = this.readSaved(this.path(id));
        if (!saved) return;
        let result = saved;
        if ('status' in saved) {
            const { status, result: stored } = saved;
            if (typeof status !== 'string' || !summaryStatuses.includes(status)) return null;
            if (stored == null) return status === 'completed' ? null : undefined;
            if (status === 'idle' || !isSummaryRecord(stored)) return null;
            if (typeof stored.text === 'string' && !isSavedTextResult(stored)) return null;
            result = stored;
        }

        const text = summaryText(result);
        return text === undefined ? null : { ...result, text };
    }
    /** Supply the saved artifact with its normalized text for plugin consumers. */
    savedArtifact(id: string): Readonly<Record<string, unknown>> | undefined {
        return this.readSavedContent(id) ?? undefined;
    }
    isRunning(id: string) { return this.active.has(id); }
    isBusy() { return this.active.size > 0; }
    private readState(id: string): SummaryState {
        const path = this.path(id);
        let state = this.active.get(id);
        if (!state) {
            const saved = this.readSaved(path) as SummaryState | undefined;
            if (saved && (!summaryStatuses.includes(saved.status) ||
                (saved.result != null && !isSavedTextResult(saved.result)) ||
                (saved.status === 'completed' && !saved.result)))
                throw new SavedSummaryReadError();
            state = saved ?? { status: 'idle' };
        }
        return state;
    }
    savedText(id: string) {
        const result = this.readSavedContent(id);
        if (result === null) throw new SavedSummaryReadError();
        return result?.text;
    }
    private recoverState(id: string): SummaryState {
        const state = this.readState(id);
        if (!this.isRunning(id) && state.status === 'processing') {
            state.status = 'interrupted';
            state.error = 'The server restarted during summary generation. The provider may have processed and charged for pending requests. No automatic retry was made. Check before generating again.';
            this.save(id, state);
        }
        return state;
    }
    cardSource(id: string) {
        const { status, result } = this.recoverState(id);
        return { status, result: result && { transcriptHash: result.transcriptHash, prompt: result.prompt } };
    }
    get(id: string): SummaryState {
        const state = this.recoverState(id);
        let stale = false;
        if (state.result) {
            try {
                const { transcript } = assessTranscript(this.transcriptions.get(id));
                stale = !transcript || transcriptFingerprint(transcript) !== state.result.transcriptHash;
            }
            catch {
                stale = true;
            }
        }
        const instructions = resolveInstructions(this.controller.getSession(id)!, this.schedules());
        const instructionsChanged = !!state.result && state.result.prompt !== instructions.prompt;
        return { ...structuredClone(state), stale: stale || instructionsChanged, instructions, instructionsChanged };
    }
    status(id: string) {
        try {
            const state = this.get(id);
            return { status: state.status, stale: !!state.stale };
        }
        catch {
            return { status: 'failed' as const, stale: false };
        }
    }
    start(id: string, raw: unknown, suppliedContext?: readonly ContextFragment[]): SummaryState {
        const session = this.controller.getSession(id);
        if (!session)
            throw new AppError(404, 'Session not found');
        if (this.active.size)
            throw new AppError(409, 'A summary is already in progress. Wait for it to finish.');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
            Object.keys(raw).some(k => k !== 'regenerate' && k !== 'previousTranscriptHash') ||
            ('regenerate' in raw && typeof raw.regenerate !== 'boolean') ||
            ('previousTranscriptHash' in raw && (typeof raw.previousTranscriptHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.previousTranscriptHash))))
            throw new AppError(400, 'Invalid summary options.');
        if (session.status !== 'completed')
            throw new AppError(409, 'Wait for the meeting recording to complete before generating a summary.');
        const transcription = this.transcriptions.get(id);
        if (transcription.status === 'processing')
            throw new AppError(409, 'Wait for transcription to finish before generating a summary.');
        const input = assessTranscript(transcription);
        if (!input.transcript)
            throw new AppError(input.status, input.error);
        const { transcript, source } = input;
        const transcriptHash = transcriptFingerprint(transcript);
        const previous = transcription.status === 'failed' || transcription.status === 'interrupted';
        const selection = 'previousTranscriptHash' in raw ? raw.previousTranscriptHash : undefined;
        if (previous && !selection)
            throw new AppError(409, 'Select the previous successful transcript to generate a summary.');
        if (selection && (!previous || selection !== transcriptHash))
            throw new AppError(409, 'The selected transcript has changed. Review it before generating a summary.');
        const { summaryModel, ...instructions } = resolveInstructions(session, this.schedules());
        const settings = this.ai.metadata(), provider = summaryModel?.provider ?? settings.provider;
        if (!Object.hasOwn(settings.providers, provider))
            throw new AppError(400, 'The summary provider saved in Schedule is unavailable. Edit the scheduled meeting to choose another provider.');
        const preferences = settings.providers[provider];
        const model = summaryModel?.model ?? preferences.model;
        const effort = summaryModel ? summaryModel.effort ?? 'default' : preferences.effort;
        const selectedProvider = this.providers.get(provider);
        if (!selectedProvider.availability().configured)
            throw new AppError(400, 'Configure the selected provider or save its API key in AI settings first.');
        const apiKey = this.ai.key?.(provider);
        selectedProvider.describe(model, effort);
        const saved = this.get(id);
        if (saved.result && !('regenerate' in raw && raw.regenerate))
            throw new AppError(409, 'Confirm Generate again to replace the saved summary. Provider charges may apply.');
        const connectionRevision = summaryConnectionRevision(selectedProvider, model, effort);
        const job: Provenance = { provider, model, effort,
            ...(connectionRevision && { connectionRevision }),
            ...(preferences.name && { providerName: preferences.name }),
            ...instructions,
            transcriptHash, transcriptCreatedAt: transcript.createdAt, audioFile: transcript.audioFile };
        const state: SummaryState = { status: 'processing', startedAt: new Date().toISOString(), job, ...(saved.result ? { result: saved.result } : {}) };
        this.save(id, state);
        this.active.set(id, state);
        void this.run(id, { text: source, transcript }, apiKey, selectedProvider, job, state, suppliedContext);
        return this.get(id);
    }
    private async run(id: string, source: { text: string; transcript: Transcript }, apiKey: string | undefined, provider: LLMProvider, job: Provenance, state: SummaryState, suppliedContext?: readonly ContextFragment[]) {
        try {
            // Hooks finish before the first paid request. They cannot modify the job or prompt.
            let context: SummaryContext = { fragments: [], warnings: [] };
            try {
                context = await this.extensions?.beforeSummaryGeneration(id) ?? context;
            }
            catch {
                context.warnings.push('Some plugin context could not be loaded. The summary uses available sources.');
            }
            const generated = await generateSummary({
                ...job, transcript: source.text, apiKey,
                transcriptTiming: budget => selectTranscriptTiming(source.transcript, budget),
                additionalContext: context.fragments, finalContext: suppliedContext, contextWarnings: context.warnings,
            }, provider, progress => {
                state.progress = progress;
                this.save(id, state);
            });
            const completed: SummaryState = { ...state, status: 'completed', result: { ...generated, ...job, createdAt: new Date().toISOString() } };
            this.save(id, completed);
            Object.assign(state, completed);
            try {
                void this.extensions?.dispatch({ type: 'summary.generated', meetingId: id, occurredAt: new Date().toISOString() }).catch(() => { });
            }
            catch { }
        }
        catch (error) {
            const message = error instanceof AppError ? error.message : 'Could not save or generate the summary. Check the server storage and AI settings.';
            try {
                this.save(id, { ...state, status: 'failed', error: message + ' No automatic retry was made; provider charges may apply.' });
            }
            catch { /* Durable processing marker preserves prior result for restart recovery. */ }
        }
        finally {
            this.active.delete(id);
        }
    }
}
