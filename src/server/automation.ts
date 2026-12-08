import { setTimeout } from 'node:timers/promises';
import { Automation, type AutomationConfig } from '../core/automation/workflow';
import type { Controller } from '../core/meetings/controller';
import { AppError } from '../core/meetings/types';
import type { Transcriptions } from '../core/transcription/service';
import type { Summaries } from '../core/summary/service';
import type { PluginManager } from '../plugin-manager/manager';

const deepgram = { id: 'core:deepgram', title: 'Deepgram transcription' };
const summary = { id: 'core:summary', title: 'Generate summary' };

async function waitForJob(isRunning: () => boolean, read: () => { status: string; error?: string }, signal: AbortSignal) {
    while (isRunning())
        await setTimeout(200, undefined, { signal });
    signal.throwIfAborted();
    const result = read();
    if (result.status !== 'completed')
        throw new AppError(409, result.error ?? 'The processing job did not complete.');
}

export function composeAutomation(controller: Controller, transcriptions: Transcriptions, summaries: Summaries,
    plugins: PluginManager, schedules: () => { id: string; automation?: AutomationConfig }[], ready: Promise<void>) {
    const automation = new Automation(() => [deepgram, summary, ...plugins.automationCatalog()],
        async (step, id, context, signal) => {
            if (step.id === deepgram.id) {
                while (transcriptions.isBusy() || summaries.isRunning(id))
                    await setTimeout(200, undefined, { signal });
                signal.throwIfAborted();
                transcriptions.start(id, { provider: 'deepgram' });
                await waitForJob(() => transcriptions.isRunning(id), () => transcriptions.get(id), signal);
            } else if (step.id === summary.id) {
                while (summaries.isBusy() || transcriptions.isRunning(id))
                    await setTimeout(200, undefined, { signal });
                signal.throwIfAborted();
                summaries.start(id, {}, context);
                await waitForJob(() => summaries.isRunning(id), () => summaries.get(id), signal);
            } else {
                return plugins.runAutomationStep(step.id, id, step.choice, signal);
            }
            return [];
        }, id => controller.getSessionDirectory(id));
    const unsubscribe = controller.events.subscribe({
        async dispatch(event) {
            if (event.type !== 'meeting.completed') return;
            const meeting = controller.getSession(event.meetingId);
            if (meeting?.status !== 'completed' || !meeting.scheduleId) return;
            const config = schedules().find(rule => rule.id === meeting.scheduleId)?.automation;
            if (!config?.enabled) return;
            // Do not block subsequent event observers or re-enter the event bus from a job.
            void ready.then(() => automation.run(meeting.id, config)).catch(() => {
                console.error('Could not persist the automation run for meeting ' + meeting.id);
            });
        },
    });
    return { automation, closeAutomation() { unsubscribe(); automation.close(); } };
}
