import type { PluginContext } from './context';
import type { ContextFragment } from './hooks';

export interface AutomationChoice {
    id: string;
    title: string;
}

export interface AutomationStepDescriptor {
    id: string;
    title: string;
    choices?: readonly AutomationChoice[];
    /** Visible in the editor and unavailable for selection or execution. */
    planned?: true;
}

export type PlannedAutomationStep = Omit<AutomationStepDescriptor, 'planned'>;

export interface PluginAutomationStep extends AutomationStepDescriptor {
    timeoutMs?: number;
    /** Resolves after the work is saved. Return only context safe to include in a summary. */
    run(context: PluginContext, meetingId: string, choice: string | undefined, signal: AbortSignal):
        Promise<readonly Omit<ContextFragment, 'pluginId'>[]>;
}
