export type UIContribution = {
    type: 'meeting-tab';
    id: string;
    title: string;
    /** Show this tab only after the current meeting has a ready file of this kind. */
    requiresRecordingFile?: 'screenshot';
    /** The server evaluates the plugin's local availability check for this meeting. */
    requiresMeetingData?: true;
} | {
    type: 'settings';
    id: string;
    title: string;
};
