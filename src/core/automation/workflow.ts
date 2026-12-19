import { readJsonFile } from '../read-file';
import { writeJsonAtomic } from '../write-json';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { AutomationStepDescriptor, ContextFragment } from '../../plugin-sdk';
import { AppError } from '../meetings/types';
import { redact } from '../../infrastructure/security/redact';

import type { SelectedStep, StepHistory, StepSettings } from './history';
export type { SelectedStep } from './history';
const historyLimit = 64 * 1024;
export interface AutomationConfig {
    enabled: boolean;
    steps: SelectedStep[];
}
export interface AutomationRun {
    scheduleRevision?: string;
    plannedAt?: string;
    steps?: StepHistory[];
    status: 'planned' | 'not_started' | 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
    completed: string[];
    plannedSteps?: string[];
    currentStep?: string;
    error?: string;
}
export type RunStep = (step: SelectedStep, meetingId: string, context: readonly ContextFragment[], signal: AbortSignal) =>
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

function stopSteps(run: AutomationRun, status: 'failed' | 'interrupted', endedAt?: string) {
    for (const step of run.steps ?? []) {
        if (step.status === 'planned') step.status = 'not_started';
        if (step.status === 'running') {
            step.status = status;
            if (endedAt) step.endedAt = endedAt;
        }
    }
}

function readStep(value: unknown, id: string): StepHistory {
    if (!object(value) || value.id !== id || typeof value.status !== 'string' ||
        !['planned', 'not_started', 'running', 'completed', 'failed', 'interrupted'].includes(value.status)) throw Error();
    const step: StepHistory = { id, status: value.status as StepHistory['status'] };
    for (const key of ['choice', 'provider', 'model', 'effort', 'language', 'instructionsRevision', 'connectionRevision',
        'retryPolicy', 'startedAt', 'endedAt'] as const) {
        const field = value[key];
        if (field === undefined) continue;
        if (typeof field !== 'string' || field.length > 512) throw Error();
        step[key] = field;
    }
    if (typeof value.diarize === 'boolean') step.diarize = value.diarize;
    if (typeof value.maxAttempts === 'number') step.maxAttempts = value.maxAttempts;
    return step;
}

export class Automation {
    private active = new Map<string, AbortController>();
    private closing = false;
    private tail?: Promise<void>;

    constructor(private steps: () => readonly AutomationStepDescriptor[], private runStep: RunStep | undefined,
        private directory: (meetingId: string) => string, private assertWritable?: (id: string) => void,
        private meeting?: (id: string) => { status: string; automationUnavailable?: boolean } | undefined,
        private busy?: (step: SelectedStep, id: string) => boolean) {}

    catalog() { return this.steps(); }
    isRunning(id: string) { return this.active.has(id); }
    drain() {
        this.closing = true;
        return this.tail;
    }
    close() {
        this.drain();
        for (const run of this.active.values()) run.abort();
    }

    private file(id: string) { return join(this.directory(id), 'automation.json'); }

    private read(id: string): AutomationRun | undefined {
        try {
            const value = readJsonFile(this.file(id), historyLimit);
            if (!object(value) || typeof value.status !== 'string' ||
                !['planned', 'not_started', 'queued', 'running', 'completed', 'failed', 'interrupted'].includes(value.status) ||
                !Array.isArray(value.completed) || value.completed.length > 32 ||
                !value.completed.every(id => typeof id === 'string' && stepId.test(id)) ||
                (value.plannedSteps !== undefined && (!Array.isArray(value.plannedSteps) || value.plannedSteps.length > 32 ||
                    !value.plannedSteps.every(id => typeof id === 'string' && stepId.test(id)))) ||
                (value.currentStep !== undefined && (typeof value.currentStep !== 'string' || !stepId.test(value.currentStep))) ||
                (value.error !== undefined && (typeof value.error !== 'string' || value.error.length > 512))) throw Error();
            const { status, completed, plannedSteps, currentStep, error } = value as unknown as AutomationRun;
            const run: AutomationRun = { status, completed, currentStep, error, ...(plannedSteps && { plannedSteps }) };
            if (value.steps !== undefined) {
                if (!Array.isArray(value.steps) || value.steps.length !== plannedSteps?.length ||
                    typeof value.plannedAt !== 'string' || !Number.isFinite(Date.parse(value.plannedAt)) ||
                    (value.scheduleRevision !== undefined && (typeof value.scheduleRevision !== 'string' ||
                        !/^[a-f0-9-]{36,64}$/.test(value.scheduleRevision)))) throw Error();
                run.plannedAt = value.plannedAt;
                run.scheduleRevision = value.scheduleRevision;
                run.steps = value.steps.map((item, index) => readStep(item, plannedSteps[index]));
            }
            return run;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw new AppError(409, 'Cannot read the saved automation run. Check the meeting files.');
        }
    }

    status(id: string) {
        try {
            const meeting = this.meeting?.(id);
            if (meeting?.automationUnavailable)
                return { status: 'not_started' as const, completed: [], error: 'Could not save the automation plan. Check settings and storage.' };
            const saved = this.read(id);
            if (saved?.status === 'planned' && meeting && ['recording', 'stopping'].includes(meeting.status)) return saved;
            if (saved && ['planned', 'queued', 'running'].includes(saved.status) && !this.isRunning(id)) {
                const started = saved.status === 'running' || saved.completed.length || saved.currentStep;
                stopSteps(saved, 'interrupted');
                saved.status = started ? 'interrupted' : 'not_started';
                saved.error = started ? 'The service stopped during automation. Check the last result before retrying.'
                    : 'Automation did not start. No automatic retry was made.';
            }
            return saved;
        } catch {
            return { status: 'failed' as const, completed: [], error: 'Cannot read the saved automation run.' };
        }
    }

    private save(id: string, state: AutomationRun) {
        writeJsonAtomic(this.file(id), state, { compact: true, maxBytes: historyLimit, durable: true });
    }

    // Only the creator receives this one-shot capability. Disk records never authorize execution.
    plan(id: string, steps: (SelectedStep & StepSettings)[], execute: RunStep,
        scheduleRevision?: string, plannedAt = new Date().toISOString()) {
        this.assertWritable?.(id);
        if (this.active.has(id) || this.read(id)) return;
        const state: AutomationRun = {
            status: 'planned', plannedAt, scheduleRevision, completed: [], plannedSteps: steps.map(step => step.id),
            steps: steps.map(step => ({ ...step, status: 'planned' })),
        };
        this.save(id, state);
        let claimed = false;
        return async (ready?: Promise<void>) => {
            if (claimed || this.closing) return;
            claimed = true;
            await this.execute(id, state, execute, ready);
        };
    }

    async run(id: string, config: AutomationConfig | undefined) {
        if (this.closing || !config?.enabled) return;
        if (!this.runStep) {
            this.assertWritable?.(id);
            if (this.read(id)) return;
            throw new AppError(409, 'A saved schedule plan is required.');
        }
        const start = this.plan(id, parseAutomation(config).steps, this.runStep);
        await start?.();
    }

    private async execute(id: string, state: AutomationRun, execute: RunStep, ready?: Promise<void>) {
        const run = new AbortController();
        const context: ContextFragment[] = [];
        this.active.set(id, run);
        const previous = this.tail;
        let release!: () => void;
        const finished = new Promise<void>(resolve => { release = resolve; });
        const turn = this.tail = previous ? previous.then(() => finished) : finished;
        void turn.then(() => { if (this.tail === turn) this.tail = undefined; });
        try {
            if (ready) await ready;
            if (previous) {
                this.save(id, { ...state, status: 'queued' });
                await previous;
            }
            for (const step of state.steps!) {
                if (!this.closing && this.busy?.(step, id)) {
                    this.save(id, { ...state, status: 'queued' });
                    do { await setTimeout(200, undefined, { signal: run.signal }); }
                    while (!this.closing && this.busy(step, id));
                }
                if (this.closing) run.abort();
                run.signal.throwIfAborted();
                state.status = 'running';
                state.currentStep = step.id;
                step.status = 'running';
                step.startedAt = new Date().toISOString();
                this.save(id, state);
                if (!available(step, this.catalog()))
                    throw new AppError(409, 'This automation step or scenario is unavailable.');
                const fragments = await execute(step, id, context, run.signal);
                run.signal.throwIfAborted();
                context.push(...fragments);
                state.completed.push(step.id);
                step.status = 'completed';
                step.endedAt = new Date().toISOString();
                delete state.currentStep;
            }
            this.save(id, { ...state, status: 'completed', currentStep: undefined });
        } catch (error) {
            if (this.closing) run.abort();
            const message = run.signal.aborted ? 'The service stopped during automation.' :
                error instanceof AppError ? redact(error.message).slice(0, 512) : 'The automation step could not finish.';
            const status = run.signal.aborted ? 'interrupted' : 'failed';
            stopSteps(state, status, new Date().toISOString());
            const neverStarted = state.scheduleRevision && !state.currentStep && !state.completed.length;
            this.save(id, { ...state, status: neverStarted ? 'not_started' : status, error: message });
        } finally {
            this.active.delete(id);
            release();
        }
    }
}
