export interface MeetingSnapshot {
    readonly id: string;
    readonly meetingName: string;
    readonly status: string;
    readonly createdAt: string;
}
export interface TranscriptSnapshot {
    readonly provider: string;
    readonly model: string;
    readonly text: string;
    readonly language: string;
    readonly segments: readonly {
        readonly start: number;
        readonly end: number;
        readonly text: string;
        readonly speaker?: number;
    }[];
}
export interface SummarySnapshot {
    readonly text: string;
    readonly createdAt: string;
}
export type PluginLogEvent='activated'|'deactivated'|'operation-completed'|'operation-failed';
export interface PluginContext {
    readonly meetings: {
        get(id: string): MeetingSnapshot | undefined;
    };
    readonly transcripts: {
        get(id: string): TranscriptSnapshot | undefined;
    };
    readonly summaries: {
        get(id: string): SummarySnapshot | undefined;
    };
    readonly settings: {
        get(): Readonly<Record<string, unknown>>;
    };
    readonly storage: {
        read(key: string): unknown;
        write(key: string, value: unknown): void;
    };
    readonly log: (event: PluginLogEvent) => void;
}
