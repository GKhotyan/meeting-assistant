export type AIProvider = string;
export interface ModelCapabilities {
    contextTokens: number;
    outputTokens: number;
    contextFallback: boolean;
    reasoningEfforts: readonly string[];
}
export type ReportedUsage = {
    inputTokens?: number; outputTokens?: number; totalTokens?: number;
    reasoningTokens?: number; cachedInputTokens?: number;
};
export interface LLMInput {
    /** Operation-owned accounting replaces the generic chat counter when provided. */
    onUsage?: (usage: ReportedUsage) => void;
    model: string;
    effort: string;
    apiKey?: string;
    messages: {
        role: 'system' | 'user';
        content: string;
        image?: { bytes: Uint8Array; mime: 'image/jpeg' | 'image/png' | 'image/webp' };
    }[];
    /** Request a JSON object; providers own the wire format. Omitted for ordinary text summaries. */
    responseFormat?: 'json';
    /** Called immediately before transport. A thrown error prevents the request. */
    beforeRequest?: () => void;
    signal?: AbortSignal;
}
export interface LLMResult {
    provider: string;
    model: string;
    text: string;
    usage: {
        inputTokens: number;
        outputTokens: number;
    };
}
export interface LLMProvider {
    readonly id: string;
    readonly name: string;
    /** Nonsecret destination of the captured provider. Only profile-bound models override the requested model. */
    readonly destination?: { readonly endpoint: string; readonly revision?: string; readonly model?: string };
    /** Process-local credential identity for manual forms only. */
    readonly credentialVersion?: string;
    availability(): {
        configured: boolean;
    };
    describe(model: string, effort: string): ModelCapabilities;
    readonly imageModels?: readonly string[];
    supportsJsonOutput?(model: string): boolean;
    supportsImageInput?(model: string): boolean;
    supportsImageJsonOutput?(model: string): boolean;
    generate(input: LLMInput): Promise<LLMResult>;
}
export interface LLMProviders {
    get(id: string): LLMProvider;
}
