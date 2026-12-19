export interface TranscriptSegment {
    start: number;
    end: number;
    text: string;
    speaker?: number;
}
export interface STTResult {
    provider: string;
    model: string;
    /** Set when the model identity comes from deployment configuration or from the engine response. */
    modelSource?: 'configuration' | 'response';
    text: string;
    language: string;
    /** Language reported by the engine for an automatic selection. */
    detectedLanguage?: string;
    segments: TranscriptSegment[];
    createdAt: string;
}
export interface STTPreferences {
    language: string;
    diarize: boolean;
}

/** The caller retains ownership of the validated stream. Batch only; no live STT capability. */
export interface STTInput extends STTPreferences {
    audio: import('node:stream').Readable;
    size: number;
    /** Stops additional requests without cancelling an upload already in progress. */
    stopping?: AbortSignal;
    signal?: AbortSignal;
}
export interface STTProvider {
    readonly id: string;
    readonly name: string;
    readonly model?: string;
    readonly mayIncurCharges?: boolean;
    readonly configurationHint?: string;
    readonly capabilities: readonly string[];
    readonly languages?: readonly string[];
    /** Capture the destination, effective settings and provider bound to that connection. */
    snapshot?(): { endpoint: string; provider: STTProvider; preferences?: STTPreferences; connectionRevision?: string };
    availability(): {
        configured: boolean;
    };
    transcribe(input: STTInput): Promise<STTResult>;
}
export interface STTProviders {
    get(id: string): STTProvider;
}
