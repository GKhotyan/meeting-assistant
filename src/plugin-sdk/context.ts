import type { Readable } from 'node:stream';

export interface ReadyScreenshot {
    readonly name: string;
    open(): Readable;
    readSidecar(): string | undefined;
}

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
export interface JiraCloudConnection {
    readonly baseUrl: string;
    readonly email: string;
    readonly apiToken: string;
}

export interface OutgoingWebhookConnection {
    readonly url: string;
    readonly token: string;
    readonly mapping: unknown;
}

export interface PluginContext {
    /** Provisioned only for the built-in Outgoing Webhooks plugin. */
    readonly outgoingWebhooks?: {
        readonly connection: {
            get(): OutgoingWebhookConnection | undefined;
            save(connection: OutgoingWebhookConnection): void;
        };
        savedSummary(meetingId: string): Readonly<Record<string, unknown>> | undefined;
    };
    /** Provisioned only for the built-in Jira plugin. */
    readonly jira?: {
        readonly connection: {
            get(): JiraCloudConnection | undefined;
            save(connection: JiraCloudConnection): void;
        };
        issueKeys(meetingId: string): readonly string[];
        hasIssueTimeline(meetingId: string): boolean;
    };
    /** Present only for plugins declaring screenshots:read. */
    readonly screenshots?: {
        list(meetingId: string): readonly ReadyScreenshot[];
    };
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
