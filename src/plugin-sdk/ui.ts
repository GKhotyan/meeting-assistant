export interface ProjectTabContribution {
    type: 'project-tab';
    id: string;
    title: string;
}

export interface ProjectTabMount {
    readonly element: HTMLElement;
    readonly projectId: string;
    readonly tabId: string;
    readonly signal: AbortSignal;
    api(path: string, method?: 'GET' | 'POST' | 'PUT', body?: unknown, signal?: AbortSignal): Promise<unknown>;
}

export type ProjectTabCleanup = () => void | Promise<void>;
/** Export as mountProject. Keep DOM writes within element and stop work on abort. */
export type MountProject = (options: ProjectTabMount) =>
    void | ProjectTabCleanup | Promise<void | ProjectTabCleanup>;

export type UIContribution = ProjectTabContribution | {
    type: 'meeting-tab';
    id: string;
    title: string;
    /** Show this tab only after the current meeting has a ready file of this kind. */
    requiresRecordingFile?: 'screenshot';
    /** The server evaluates the plugin's local availability check for this meeting. */
    requiresMeetingData?: true;
    /** Keep a tab that requires meeting data visible and disabled until the availability check passes. */
    showWhenUnavailable?: true;
    /** Highlight this tab only for the given automation step from the same plugin. */
    automationStep?: string;
} | {
    type: 'settings';
    id: string;
    title: string;
};
