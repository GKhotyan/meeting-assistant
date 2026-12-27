import { llmForm } from './destination';
import { WorkLifecycle, untilCancelled } from '../work-lifecycle';
import type { EventSink, SummaryExtensions, ContextFragment, SummaryContext } from '../../plugin-sdk';
import { readJsonFile } from '../read-file';
import { writeJsonAtomic } from '../write-json';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { MeetingReader, Session } from '../meetings/types';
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
import { generateSummary, type SummaryFormatting, type GeneratedSummary, type SummaryProgress } from './generate';
import type { LLMProviders } from '../../providers/llm/types';
import { resolveInstructions, type SummaryInstructions, type SummarySchedule } from './instructions';
import { isSummaryRecord, summaryText } from './saved-summary';
import { selectTranscriptTiming } from './context';
import { assessTranscript, transcriptFingerprint } from './source';
export { summarySource, transcriptFingerprint } from './source';

const maxBytes = 3 * 1024 * 1024;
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
type GenerationContext = { reviewed: SummaryContext } | { suppliedContext: readonly ContextFragment[]; planned: SummaryInstructions };
interface SummaryBlocker {
    message: string;
    meetingTab: string;
}

interface SummaryHooks extends EventSink, SummaryExtensions {
    summarySources?(): { id: string; revision: number }[];
    finalFormatting?: SummaryFormatting;
    referenceVersion?(id: string): string | undefined;
    manualBlocker?(session: Session): SummaryBlocker | undefined;
}

const refreshSummary = 'Refresh the summary and review the transcript, instructions, additional sources and AI destination again.';

export class Summaries {
    private active = new Map<string, SummaryState>();
    constructor(private controller: MeetingReader, private transcriptions: Pick<Transcriptions, 'get'>, private ai: SummarySettings, private providers: LLMProviders, private schedules: () => SummarySchedule[] = () => [], private extensions?: SummaryHooks, private work = new WorkLifecycle()) { }
    private path(id: string) {
        if (!(this.controller.hasSession?.(id) ?? this.controller.getSession(id)))
            throw new AppError(404, 'Session not found');
        return join(this.controller.getSessionDirectory(id), 'summary.json');
    }
    private save(id: string, state: SummaryState) {
        writeJsonAtomic(this.path(id), state, { compact: true, maxBytes, durable: state.status === 'processing' && !state.progress });
    }
    private readSaved(path: string): Record<string, unknown> | undefined {
        try {
            const saved: unknown = readJsonFile(path, maxBytes);
            if (!isSummaryRecord(saved))
                throw Error();
            return saved;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw new SavedSummaryReadError();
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
            if (!this.controller.recoveryPending?.(id)) {
                try { this.save(id, state); }
                catch { state.error += ' Could not save the interrupted status. Check storage before retrying.'; }
            }
        }
        return state;
    }
    cardSource(id: string) {
        const { status, result } = this.recoverState(id);
        return { status, result: result && { transcriptHash: result.transcriptHash, prompt: result.prompt } };
    }
    private manualInstructions(session: Session) {
        const schedules = this.schedules();
        const instructions = resolveInstructions(session, schedules);
        const revision = schedules.find(rule => rule.id === instructions.scheduleId)?.revision;
        return { instructions, revision };
    }
    private snapshot(id: string, forForm: boolean) {
        const state = this.recoverState(id);
        const session = this.controller.getSession(id)!;
        const { instructions, revision } = this.manualInstructions(session);
        const instructionsChanged = !!state.result && state.result.prompt !== instructions.prompt;
        let hash: string | undefined, previous = false, processing = false;
        if (state.result || forForm) {
            try {
                const transcription = this.transcriptions.get(id);
                const { transcript } = assessTranscript(transcription);
                if (transcript) hash = transcriptFingerprint(transcript);
                previous = transcription.status === 'failed' || transcription.status === 'interrupted';
                processing = transcription.status === 'processing';
            } catch { /* Saved summaries remain readable when the source is unavailable. */ }
        }
        const reference = this.extensions?.finalFormatting?.reference;
        const savedVersion = reference && Array.isArray(state.result?.additionalContext) &&
            state.result.additionalContext.find(item => item && reference.appliesTo(item))?.content;
        const referenceChanged = !!savedVersion && savedVersion !== this.extensions?.referenceVersion?.(id);
        const stale = referenceChanged || instructionsChanged || (!!state.result && hash !== state.result.transcriptHash);
        return { session, revision, hash, previous, processing,
            state: { ...structuredClone(state), stale, instructions, instructionsChanged } };
    }
    get(id: string): SummaryState {
        return this.snapshot(id, false).state;
    }
    private resolveTarget(resolved: SummaryInstructions) {
        const { summaryModel, ...instructions } = resolved;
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
        return { apiKey, provider, preferences, model, effort, selectedProvider, instructions };
    }
    private async readContext(id: string): Promise<SummaryContext> {
        if (!this.extensions) return { fragments: [], warnings: [] };
        try {
            const { fragments, warnings } = await untilCancelled(this.extensions.beforeSummaryGeneration(id), this.work.cancellation);
            return structuredClone({ fragments, warnings });
        } catch {
            return { fragments: [], warnings: ['Some plugin context could not be loaded. The summary uses available sources.'] };
        }
    }

    private sources() {
        return this.extensions?.summarySources?.() ?? [];
    }

    private version(session: Session, revision: string | undefined, hash: string, previous: boolean, instructions: SummaryInstructions,
        result: SummaryResult | undefined, target: ReturnType<Summaries['resolveTarget']>, context: SummaryContext) {
        return llmForm(target.selectedProvider, target.model, target.effort, target.apiKey,
            ['summary', session.id, session.createdAt, session.meetingName, session.scheduleId, revision, hash, previous,
                instructions, result, this.sources(), context.fragments, context.warnings]);
    }

    async form(id: string): Promise<SummaryState & Partial<ReturnType<typeof llmForm>> & {
        sourceHash?: string; formError?: string; contextSources?: string[]; blockedBy?: SummaryBlocker;
    }> {
        const before = this.snapshot(id, true);
        if (!before.hash || before.processing || before.state.status === 'processing') return before.state;
        const blocker = this.extensions?.manualBlocker?.(before.session);
        if (blocker) return { ...before.state, sourceHash: before.hash, blockedBy: blocker };
        const sources = this.sources();
        const context = await this.readContext(id);
        const { state, session, revision, hash, previous, processing } = this.snapshot(id, true);
        if (!hash || processing || state.status === 'processing') return state;
        if (hash !== before.hash || JSON.stringify(sources) !== JSON.stringify(this.sources()))
            return { ...state, formError: refreshSummary };
        const blockedBy = this.extensions?.manualBlocker?.(session);
        if (blockedBy) return { ...state, sourceHash: hash, blockedBy };
        try {
            const target = this.resolveTarget(state.instructions);
            const contextSources = [...new Set(context.fragments.map(item => item.pluginId + ' · ' + item.source))];
            return { ...state, sourceHash: hash, contextSources,
                ...this.version(session, revision, hash, previous, state.instructions, state.result, target, context) };
        } catch (error) {
            const advice = error instanceof AppError && error.status < 500 ? error.message : 'Check AI settings.';
            return { ...state, formError: 'Summary generation unavailable. ' + advice };
        }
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
    async start(id: string, raw: unknown, checkAdmission?: () => void): Promise<SummaryState> {
        this.work.assertOpen();
        if (!this.controller.getSession(id)) throw new AppError(404, 'Session not found');
        const sources = this.sources();
        const context = await this.readContext(id);
        // A later async hook can overlap a write to an earlier source. Check stability before admission.
        if (sources.length || context.fragments.length) {
            const current = await this.readContext(id);
            if (JSON.stringify(context) !== JSON.stringify(current))
                throw new AppError(409, refreshSummary);
        }
        if (JSON.stringify(sources) !== JSON.stringify(this.sources()))
            throw new AppError(409, refreshSummary);
        checkAdmission?.();
        this.launch(id, raw, { reviewed: context });
        return this.get(id);
    }

    async startAutomated(id: string, context: readonly ContextFragment[], instructions: SummaryInstructions) {
        const { state, done } = this.launch(id, {}, { suppliedContext: context, planned: instructions });
        await done;
        return { status: state.status, error: state.error };
    }

    private launch(id: string, raw: unknown, inputContext: GenerationContext) {
        const planned = 'planned' in inputContext ? inputContext.planned : undefined;
        this.work.assertOpen();
        const session = this.controller.getSession(id);
        if (!session)
            throw new AppError(404, 'Session not found');
        if (this.controller.recoveryPending?.(id))
            throw new AppError(409, 'Meeting recovery is pending. Check storage and restart the server.');
        if (this.active.size)
            throw new AppError(409, 'A summary is already in progress. Wait for it to finish.');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
            Object.keys(raw).some(k => k !== 'formVersion' && k !== 'regenerate' && k !== 'previousTranscriptHash') ||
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
            throw new AppError(planned ? input.status : 409, input.error);
        const { transcript, source } = input;
        const transcriptHash = transcriptFingerprint(transcript);
        const previous = transcription.status === 'failed' || transcription.status === 'interrupted';
        const selection = 'previousTranscriptHash' in raw ? raw.previousTranscriptHash : undefined;
        if (previous && !selection)
            throw new AppError(409, 'Select the previous successful transcript to generate a summary.');
        if (selection && (!previous || selection !== transcriptHash))
            throw new AppError(409, 'The selected transcript has changed. Review it before generating a summary.');
        const blockedBy = !planned && this.extensions?.manualBlocker?.(session);
        if (blockedBy) throw new AppError(409, blockedBy.message);
        const { instructions: resolved, revision } = planned
            ? { instructions: planned, revision: undefined } : this.manualInstructions(session);
        const saved = this.recoverState(id);
        let target;
        try { target = this.resolveTarget(resolved); }
        catch (error) {
            if (planned) throw error;
            throw new AppError(409, 'Refresh the summary and check the provider and API key in AI settings.');
        }
        const { apiKey, provider, preferences, model, effort, selectedProvider, instructions } = target;
        if ('reviewed' in inputContext) {
            const form = this.version(session, revision, transcriptHash, previous, resolved, saved.result, target, inputContext.reviewed);
            if (!('formVersion' in raw) || raw.formVersion !== form.formVersion)
                throw new AppError(409, refreshSummary);
        }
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
        return { state, done: this.work.track(this.run(id, { text: source, transcript }, apiKey, selectedProvider, job, state, inputContext)) };
    }
    private async run(id: string, source: { text: string; transcript: Transcript }, apiKey: string | undefined, provider: LLMProvider, job: Provenance, state: SummaryState,
        inputContext: GenerationContext) {
        try {
            const context = 'reviewed' in inputContext ? inputContext.reviewed : await this.readContext(id);
            const suppliedContext = 'suppliedContext' in inputContext ? inputContext.suppliedContext : undefined;
            const generated = await generateSummary({
                ...job, transcript: source.text, apiKey, stopping: this.work.stopping, signal: this.work.cancellation,
                transcriptTiming: budget => selectTranscriptTiming(source.transcript, budget),
                additionalContext: context.fragments, finalContext: suppliedContext, contextWarnings: context.warnings,
                finalFormatting: this.extensions?.finalFormatting,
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
            const interrupted = this.work.stopping.aborted;
            const message = interrupted ? 'Summary generation was interrupted during shutdown.' :
                error instanceof AppError ? error.message : 'Could not save or generate the summary. Check the server storage and AI settings.';
            state.status = interrupted ? 'interrupted' : 'failed';
            state.error = message + ' No automatic retry was made; provider charges may apply.';
            try {
                this.save(id, state);
            }
            catch { /* Durable processing marker preserves prior result for restart recovery. */ }
        }
        finally {
            this.active.delete(id);
        }
    }
}
