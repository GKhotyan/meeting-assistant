export type UIContribution = {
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
