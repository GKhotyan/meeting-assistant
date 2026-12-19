import type { Session } from '../meetings/types';
import { AppError } from '../meetings/types';
import { DEFAULT_SUMMARY_PROMPT } from './prompt';

export interface SummaryModelSelection {
    provider: string;
    model?: string; // Saved connection profiles supply their own model ID.
    effort?: string;
}

export function parseSummaryModel(value: unknown): SummaryModelSelection | null {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => key !== 'provider' && key !== 'model' && key !== 'effort') ||
        !('provider' in value) || typeof value.provider !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(value.provider))
        throw new AppError(400, 'Choose a summary provider.');
    const selection: SummaryModelSelection = { provider: value.provider };
    if ('model' in value) {
        if (typeof value.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value.model))
            throw new AppError(400, 'Enter a valid summary model ID.');
        selection.model = value.model;
    }
    if ('effort' in value) {
        if (typeof value.effort !== 'string' || !['default', 'low', 'medium', 'high', 'max'].includes(value.effort))
            throw new AppError(400, 'Choose a supported reasoning effort.');
        selection.effort = value.effort;
    }
    return selection;
}

export interface SummarySchedule {
    revision?: string;
    id: string;
    name: string;
    summaryPrompt: string;
    summaryModel?: SummaryModelSelection | null;
    lastRun?: {
        sessionId?: string;
    };
}
export interface SummaryInstructions {
    prompt: string;
    promptSource: 'custom' | 'default';
    promptOrigin: 'schedule' | 'recording' | 'default';
    scheduleId?: string;
    scheduleName?: string;
    summaryModel?: SummaryModelSelection;
}
/** A schedule is a live template; each generation snapshots the resolved text.
 * Legacy linkage uses recorded launch identity, never a guessed meeting name. */
export function resolveInstructions(session: Pick<Session, 'id' | 'scheduleId' | 'summaryPrompt' | 'summaryPromptSource'>, schedules: SummarySchedule[]): SummaryInstructions {
    const schedule = session.scheduleId
        ? schedules.find(s => s.id === session.scheduleId)
        : schedules.find(s => s.lastRun?.sessionId === session.id);
    if (schedule)
        return {
            prompt: schedule.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
            promptSource: schedule.summaryPrompt ? 'custom' : 'default', promptOrigin: 'schedule',
            scheduleId: schedule.id, scheduleName: schedule.name,
            ...(schedule.summaryModel ? { summaryModel: schedule.summaryModel } : {}),
        };
    return {
        prompt: session.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
        promptSource: session.summaryPromptSource === 'custom' ? 'custom' : 'default',
        promptOrigin: session.summaryPrompt ? 'recording' : 'default',
    };
}
