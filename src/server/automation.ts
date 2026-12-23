import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Automation, parseAutomation, type AutomationConfig, type RunStep } from '../core/automation/workflow';
import type { StepSettings } from '../core/automation/history';
import type { Controller } from '../core/meetings/controller';
import { AppError } from '../core/meetings/types';
import type { Transcriptions } from '../core/transcription/service';
import type { Summaries } from '../core/summary/service';
import { resolveInstructions, type SummarySchedule } from '../core/summary/instructions';
import type { PluginManager } from '../plugin-manager/manager';
import { PluginRouteConflict } from '../plugin-sdk';
import type { AISettings } from '../infrastructure/settings/ai';
import type { CompatibleModelSettings } from '../infrastructure/settings/compatible-models';

const deepgram = { id: 'core:deepgram', title: 'Deepgram transcription' };
const summary = { id: 'core:summary', title: 'Generate summary' };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Connections {
    ai: AISettings;
    compatibleModels: CompatibleModelSettings;
    sttModel: string;
    sttKey(): string;
    image(): { provider: string; model: string; instructionsRevision: string; maxAttempts?: number; retryPolicy: string };
    jira(): unknown;
    webhook(): unknown;
}

export function composeAutomation(controller: Controller, transcriptions: Transcriptions, summaries: Summaries,
    plugins: PluginManager, schedules: () => (SummarySchedule & { automation?: AutomationConfig; revision?: string })[],
    ready: Promise<void>, connections: Connections) {
    // Never persist credentials, URLs or an unkeyed digest of a credential. Only live plans can run.
    const key = randomBytes(32);
    const revision = (value: unknown) => createHmac('sha256', key).update(JSON.stringify([value])).digest('hex');
    function llmRevision(provider: string) {
        const profile = connections.compatibleModels.profiles().find(item => item.id === provider);
        if (profile) return revision([profile.id, profile.baseUrl, profile.connectionRevision, profile.model, profile.apiKey]);
        return revision([provider, connections.ai.key(provider)]);
    }
    const automation = new Automation(() => [deepgram, summary, ...plugins.automationCatalog()],
        undefined,
        id => controller.getSessionDirectory(id), id => controller.assertWritable(id),
        id => controller.getRecordedSession(id),
        (step, id) => (step.id === deepgram.id && (transcriptions.isBusy() || summaries.isRunning(id))) ||
            (step.id === summary.id && (summaries.isBusy() || transcriptions.isRunning(id))));

    if (controller.readOnly) return { automation, closeAutomation: () => automation.drain() };
    controller.prepareAutomation = (id, scheduleId) => {
        const rule = schedules().find(item => item.id === scheduleId);
        if (!rule?.automation?.enabled) return;
        const { steps } = parseAutomation(rule.automation);
        const plannedAt = new Date().toISOString();
        const instructions = resolveInstructions({ id, scheduleId }, [rule]);
        const scheduleRevision = rule.revision && /^[a-f0-9-]{36}$/.test(rule.revision)
            ? rule.revision : hash([rule.id, rule.name, rule.summaryPrompt, rule.summaryModel, steps]);
        function settings(step: string): StepSettings {
            switch (step) {
                case deepgram.id:
                    return { provider: 'deepgram', model: connections.sttModel,
                        connectionRevision: revision(connections.sttKey()) };
                case summary.id: {
                    const ai = connections.ai.metadata();
                    const selection = instructions.summaryModel;
                    const provider = selection?.provider ?? ai.provider;
                    const preferences = ai.providers[provider];
                    if (!preferences) throw Error();
                    const model = selection?.model ?? preferences.model;
                    const effort = selection ? selection.effort ?? 'default' : preferences.effort;
                    return { provider, model, effort, instructionsRevision: hash(instructions.prompt),
                        connectionRevision: llmRevision(provider) };
                }
                case 'ai-screen-analysis:analyze': {
                    const image = connections.image();
                    return { ...image, connectionRevision: llmRevision(image.provider) };
                }
                case 'jira:issues': return { connectionRevision: revision(connections.jira()) };
                case 'outgoing-webhooks:send': return { connectionRevision: revision(connections.webhook()) };
                default: return {};
            }
        }
        const snapshot = new Map(steps.map(({ id }) => {
            try { return [id, settings(id)] as const; }
            catch { return [id, undefined] as const; }
        }));
        const selected = snapshot.get(summary.id);
        if (selected?.provider) instructions.summaryModel = {
            provider: selected.provider, model: selected.model, effort: selected.effort,
        };
        const plannedSteps = steps.map(step => {
            const saved = snapshot.get(step.id);
            if (saved || step.id !== summary.id) return { ...step, ...saved };
            return { ...step, ...instructions.summaryModel, instructionsRevision: hash(instructions.prompt) };
        });
        const execute: RunStep = async (step, meetingId, context, signal) => {
            const saved = snapshot.get(step.id);
            if (!saved) throw new AppError(409, 'The step configuration was unavailable when the meeting started.');
            const changed = 'The planned connection or processing settings changed. Review before running manually.';
            const matches = () => {
                try { return isDeepStrictEqual(saved, settings(step.id)); }
                catch { return false; }
            };
            if (step.id !== deepgram.id && step.id !== summary.id)
                return plugins.runAutomationStep(step.id, meetingId, step.choice, signal, () => {
                    if (!matches()) throw new PluginRouteConflict(changed);
                });
            const stt = step.id === deepgram.id;
            signal.throwIfAborted();
            if (!matches()) throw new AppError(409, changed);
            let result;
            if (stt) {
                const attempt = await transcriptions.startAutomated(meetingId, { provider: saved.provider });
                step.language = attempt.language;
                step.diarize = attempt.diarize;
                result = attempt;
            } else {
                result = await summaries.startAutomated(meetingId, context, instructions);
            }
            if (result.status !== 'completed')
                throw new AppError(409, result.error ?? 'The processing job did not complete.');
            return [];
        };
        return {
            persist() {
                const start = automation.plan(id, plannedSteps, execute,
                    scheduleRevision, plannedAt);
                if (start) return () => {
                    void start(ready).catch(() => console.error('Could not persist automation for meeting ' + id));
                };
            },
        };
    };
    return { automation, closeAutomation() { controller.prepareAutomation = undefined; return automation.drain(); } };
}
