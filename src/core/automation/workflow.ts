import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AutomationStepDescriptor, ContextFragment } from '../../plugin-sdk';
import { AppError } from '../meetings/types';
import { redact } from '../../infrastructure/security/redact';

export interface SelectedStep {
    id: string;
    choice?: string;
}
export interface AutomationConfig {
    enabled: boolean;
    steps: SelectedStep[];
}
export interface AutomationRun {
    status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
    completed: string[];
    plannedSteps?: string[];
    currentStep?: string;
    error?: string;
}
type RunStep = (step: SelectedStep, meetingId: string, context: readonly ContextFragment[], signal: AbortSignal) =>
    Promise<readonly ContextFragment[]>;

function object(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const stepId = /^[a-z][a-z0-9-]{0,79}:[a-z][a-z0-9-]{0,79}$/;
const choiceId = /^[a-z][a-z0-9-]{0,79}$/;

export function parseAutomation(raw: unknown): AutomationConfig {
    if (!object(raw) || typeof raw.enabled !== 'boolean' || !Array.isArray(raw.steps) || raw.steps.length > 32)
        throw new AppError(400, 'Invalid automation settings.');
    const ids = new Set<string>();
    const steps = raw.steps.map((item: unknown) => {
        if (!object(item) || typeof item.id !== 'string' || !stepId.test(item.id) || ids.has(item.id) ||
            (item.choice !== undefined && (typeof item.choice !== 'string' || !choiceId.test(item.choice))))
            throw new AppError(400, 'Choose valid automation steps without duplicates.');
        ids.add(item.id);
        return { id: item.id, ...(typeof item.choice === 'string' ? { choice: item.choice } : {}) };
    });
    if (raw.enabled && !steps.length)
        throw new AppError(400, 'Add a step before enabling automation.');
    return { enabled: raw.enabled, steps };
}

function available(step: SelectedStep, catalog: readonly AutomationStepDescriptor[]) {
    const descriptor = catalog.find(item => item.id === step.id);
    return descriptor && !descriptor.planned &&
        (descriptor.choices ? descriptor.choices.some(item => item.id === step.choice) : step.choice === undefined);
}

export function validateAutomation(raw: unknown, catalog: readonly AutomationStepDescriptor[], previous?: AutomationConfig) {
    const config = parseAutomation(raw);
    for (const step of config.steps) {
        if (!available(step, catalog) && !previous?.steps.some(item => item.id === step.id && item.choice === step.choice))
            throw new AppError(400, 'The selected automation step or scenario is unavailable.');
    }
    return config;
}

export class Automation {
    private active = new Map<string, AbortController>();
    private closing = false;
    private tail?: Promise<void>;

    constructor(private steps: () => readonly AutomationStepDescriptor[], private runStep: RunStep,
        private directory: (meetingId: string) => string) {}

    catalog() { return this.steps(); }
    isRunning(id: string) { return this.active.has(id); }
    close() {
        this.closing = true;
        for (const run of this.active.values()) run.abort();
    }

    private file(id: string) { return join(this.directory(id), 'automation.json'); }

    private read(id: string): AutomationRun | undefined {
        let fd: number | undefined;
        try {
            fd = openSync(this.file(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > 16384) throw Error();
            const value = JSON.parse(readFileSync(fd, 'utf8'));
            if (!object(value) || typeof value.status !== 'string' ||
                !['queued', 'running', 'completed', 'failed', 'interrupted'].includes(value.status) ||
                !Array.isArray(value.completed) || value.completed.length > 32 ||
                !value.completed.every(id => typeof id === 'string' && stepId.test(id)) ||
                (value.plannedSteps !== undefined && (!Array.isArray(value.plannedSteps) || value.plannedSteps.length > 32 ||
                    !value.plannedSteps.every(id => typeof id === 'string' && stepId.test(id)))) ||
                (value.currentStep !== undefined && (typeof value.currentStep !== 'string' || !stepId.test(value.currentStep))) ||
                (value.error !== undefined && (typeof value.error !== 'string' || value.error.length > 512))) throw Error();
            const { status, completed, plannedSteps, currentStep, error } = value as unknown as AutomationRun;
            return { status, completed, currentStep, error, ...(plannedSteps && { plannedSteps }) };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw new AppError(409, 'Cannot read the saved automation run. Check the meeting files.');
        } finally {
            if (fd !== undefined) closeSync(fd);
        }
    }

    status(id: string) {
        try {
            const saved = this.read(id);
            if ((saved?.status === 'queued' || saved?.status === 'running') && !this.isRunning(id))
                return { ...saved, status: 'interrupted' as const, error: 'The service stopped during automation.' };
            return saved;
        } catch {
            return { status: 'failed' as const, completed: [], error: 'Cannot read the saved automation run.' };
        }
    }

    private save(id: string, state: AutomationRun) {
        const path = this.file(id), temporary = path + '.' + randomUUID() + '.tmp';
        try {
            writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            renameSync(temporary, path);
        } finally {
            try { unlinkSync(temporary); } catch { /* Renamed or never created. */ }
        }
    }

    async run(id: string, config: AutomationConfig | undefined) {
        if (this.closing || !config?.enabled || this.active.has(id) || this.read(id)) return;
        const { steps } = parseAutomation(config);
        const run = new AbortController();
        const state: AutomationRun = { status: 'running', completed: [], plannedSteps: steps.map(step => step.id) };
        const context: ContextFragment[] = [];
        this.active.set(id, run);
        const previous = this.tail;
        let release!: () => void;
        const finished = new Promise<void>(resolve => { release = resolve; });
        const turn = this.tail = previous ? previous.then(() => finished) : finished;
        void turn.then(() => { if (this.tail === turn) this.tail = undefined; });
        try {
            if (previous) {
                this.save(id, { ...state, status: 'queued' });
                await previous;
            }
            for (const step of steps) {
                run.signal.throwIfAborted();
                state.currentStep = step.id;
                this.save(id, state);
                if (!available(step, this.catalog()))
                    throw new AppError(409, 'This automation step or scenario is unavailable.');
                const fragments = await this.runStep(step, id, context, run.signal);
                run.signal.throwIfAborted();
                context.push(...fragments);
                state.completed.push(step.id);
            }
            this.save(id, { ...state, status: 'completed', currentStep: undefined });
        } catch (error) {
            const message = run.signal.aborted ? 'The service stopped during automation.' :
                error instanceof AppError ? redact(error.message).slice(0, 512) : 'The automation step could not finish.';
            this.save(id, { ...state, status: run.signal.aborted ? 'interrupted' : 'failed', error: message });
        } finally {
            this.active.delete(id);
            release();
        }
    }
}
