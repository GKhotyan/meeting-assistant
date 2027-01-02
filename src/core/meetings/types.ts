export type RecordingMode = "video" | "screenshots" | "audio";
export type Status = "queued" | "joining" | "waiting" | "retrying" | "recording" | "stopping" | "completed" | "failed" | "interrupted";
export interface RecordingFile {
    id: string;
    name: string;
    kind: "audio" | "screen" | "screenshot";
    status: "partial" | "ready";
    startedAtMs: number;
    endedAtMs?: number;
    audioOffsetMs?: number;
    bytes: number;
}
export interface ConnectionAttempt {
    number: number;
    startedAt: string;
    endedAt?: string;
    outcome: "connecting" | "connected" | "failed" | "cancelled";
    error?: string;
}
export interface ModelSelection {
    provider: string;
    profileVersion?: string;
    model?: string; // Saved connection profiles supply their own model ID.
    effort?: string;
}
export interface Session {
    id: string;
    meetingName: string;
    scheduleId?: string;
    summaryScheduleId?: string;
    automationUnavailable?: boolean;
    projectId?: string | null;
    summaryPrompt?: string;
    summaryPromptSource?: "default" | "custom";
    summaryModel?: ModelSelection;
    issueInsightsModel?: ModelSelection;
    botName: string;
    nameWarning?: string;
    recordingMode?: RecordingMode;
    createdAt: string;
    status: Status;
    files: RecordingFile[];
    error?: string;
    endedAt?: string;
    interruptionDetectedAt?: string;
    attempts?: ConnectionAttempt[];
    nextRetryAt?: string;
}
export interface StartInput {
    projectId?: string | null;
    meetingUrl: string;
    meetingName?: string;
    summaryPrompt?: string;
    botName: string;
    recordingMode?: RecordingMode;
}
export class AppError extends Error {
    constructor(public status: number, message: string, public readonly conflictCode?: "meeting_active") {
        super(message);
    }
}
export const terminal = (s: Status) => ["completed", "failed", "interrupted"].includes(s);

/** Read-only session access shared by recording and derived-data services. */
export interface MeetingReader {
    recoveryPending?(id: string): boolean;
    hasSession?(id: string): boolean;
    getSession(id: string): Session | undefined;
    getSessionDirectory(id: string): string;
}
