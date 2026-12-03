export type AIProvider = string;
export interface ModelCapabilities {
    contextTokens: number;
    outputTokens: number;
    contextFallback: boolean;
    reasoningEfforts: readonly string[];
}
export interface LLMInput {
    model: string;
    effort: string;
    apiKey?: string;
    messages: {
        role: 'system' | 'user';
        content: string;
    }[];
    /** Request a JSON object; providers own the wire format. Omitted for ordinary text summaries. */
    responseFormat?: 'json';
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
    availability(): {
        configured: boolean;
    };
    describe(model: string, effort: string): ModelCapabilities;
    generate(input: LLMInput): Promise<LLMResult>;
}
export interface LLMProviders {
    get(id: string): LLMProvider;
}
