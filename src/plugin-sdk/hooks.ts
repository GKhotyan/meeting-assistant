export interface ContextFragment {
    pluginId: string;
    source: string;
    content: string;
    links?: readonly string[];
}
export interface SummaryContext {
    fragments: ContextFragment[];
    warnings: string[];
}
export interface SummaryExtensions {
    beforeSummaryGeneration(meetingId: string): Promise<SummaryContext>;
}
