export interface ContextFragment {
    pluginId: string;
    source: string;
    content: string;
    links?: readonly string[];
    /** Optional source-defined label for provenance. */
    kind?: string;
    /** Supply this context only to the summary request or final merge. */
    finalOnly?: true;
    /** Include audio-relative transcript timings in the final request when the budget allows. */
    includeTranscriptTiming?: true;
}
export interface SummaryContext {
    fragments: ContextFragment[];
    warnings: string[];
}
export interface SummaryExtensions {
    beforeSummaryGeneration(meetingId: string): Promise<SummaryContext>;
}

/** Optional output produced by the same model request as the final summary. */
export interface SummaryOutputExtension {
    readonly pluginId: string;
    readonly instructions: string;
    hasInput(fragments: readonly ContextFragment[]): boolean;
    parse(summary: string, value: unknown, fragments: readonly ContextFragment[]): unknown;
}

export interface SummaryPluginOutput {
    readonly pluginId: string;
    readonly data?: unknown;
}
