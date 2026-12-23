import type { Readable } from 'node:stream';

export interface ReadyScreenshot {
    readonly id?: string;
    readonly name: string;
    open(): Readable;
    readSidecar(): string | undefined;
}

export interface ImageAnalysisModel {
    readonly id: string;
    readonly name: string;
    readonly model: string;
}

export interface AnalysisImage {
    readonly bytes: Uint8Array;
    readonly mime: 'image/jpeg' | 'image/png' | 'image/webp';
}

export interface ImageAnalysis {
    models(saved?: Pick<ImageAnalysisModel, 'id' | 'model'>): readonly (ImageAnalysisModel & {
        /** Safe endpoint for display before starting an operation. */
        readonly endpoint?: string;
        /** Opaque selection for the current model, endpoint and credentials. */
        readonly selection: string;
        /** Opaque persistent identity of the connection, when its address can be edited. */
        readonly connectionRevision?: string;
    })[];
    prepare(id: string, selection: string, model?: string): (ImageAnalysisModel & {
        /** One attempt. beforeRequest runs immediately before network I/O and can prevent it. */
        analyze(image: AnalysisImage, instructions: string, signal: AbortSignal, beforeRequest?: () => void): Promise<string>;
    }) | undefined;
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
    readonly stale?: boolean;
    readonly processing?: boolean;
    readonly text: string;
    readonly createdAt: string;
    /** Present when the host handled output for the reading plugin. */
    readonly pluginOutput?: { readonly data?: unknown };
}
export interface SummaryTextAnalysis {
    /** A confirmation is required when the original destination is unknown or has changed. */
    destination?(meetingId: string): {
        readonly endpoint: string;
        readonly model: string;
        readonly confirmation?: string;
        /** Opaque version of the saved summary and its current AI destination. */
        readonly selection?: string;
    } | undefined;
    generate(meetingId: string, instructions: string, input: string, signal: AbortSignal,
        confirmation?: string, selection?: string): Promise<string>;
}
export type PluginLogEvent='activated'|'deactivated'|'operation-completed'|'operation-failed';
export interface JiraCloudConnection {
    readonly baseUrl: string;
    readonly email: string;
    readonly apiToken: string;
}
export interface JiraIssueSource {
    readonly id: string;
    readonly title: string;
    readonly keys: readonly string[];
}

export interface OutgoingWebhookConnection {
    readonly url: string;
    readonly token: string;
    readonly mapping: unknown;
}

export interface PluginContext {
    /** Stop launching work or issuing follow-up requests. An in-flight result may still be saved. */
    readonly stopping?: AbortSignal;
    /** Provisioned by the host for approved plugins declaring llm:analyze-summary. */
    readonly summaryTextAnalysis?: SummaryTextAnalysis;
    /** Provisioned by the host for approved plugins declaring llm:analyze-image. */
    readonly imageAnalysis?: ImageAnalysis;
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
        projectId?(meetingId: string): string | undefined;
        issueKeys(meetingId: string): readonly string[];
        hasIssueTimeline(meetingId: string): boolean;
        issueSources?(meetingId: string): readonly JiraIssueSource[];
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
