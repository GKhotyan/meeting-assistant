import type { Session, ModelSelection } from '../meetings/types';
import { DEFAULT_SUMMARY_PROMPT } from './prompt';

export interface SummarySchedule {
    revision?: string;
    id: string;
    name: string;
    summaryPrompt: string;
    summaryModel?: ModelSelection | null;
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
    summaryModel?: ModelSelection;
}
/** A schedule is a live template; each generation snapshots the resolved text.
 * Legacy linkage uses recorded launch identity, never a guessed meeting name. */
export function resolveInstructions(
    session: Pick<Session, 'id' | 'scheduleId' | 'summaryPrompt' | 'summaryPromptSource' | 'summaryModel'>,
    schedules: SummarySchedule[],
): SummaryInstructions {
    const schedule = session.scheduleId
        ? schedules.find(s => s.id === session.scheduleId)
        : schedules.find(s => s.lastRun?.sessionId === session.id);
    if (schedule)
        return {
            prompt: schedule.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
            promptSource: schedule.summaryPrompt ? 'custom' : 'default', promptOrigin: 'schedule',
            scheduleId: schedule.id, scheduleName: schedule.name,
            ...(session.summaryModel && { summaryModel: session.summaryModel }),
        };
    return {
        prompt: session.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
        promptSource: session.summaryPromptSource === 'custom' ? 'custom' : 'default',
        promptOrigin: session.summaryPrompt ? 'recording' : 'default',
        ...(session.summaryModel && { summaryModel: session.summaryModel }),
    };
}
