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
    segments: TranscriptSegment[];
    createdAt: string;
}
/** The caller retains ownership of the validated stream. Batch only; no live STT capability. */
export interface STTInput {
    audio: import('node:stream').Readable;
    size: number;
    language: string;
    diarize: boolean;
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
    availability(): {
        configured: boolean;
    };
    transcribe(input: STTInput): Promise<STTResult>;
}
export interface STTProviders {
    get(id: string): STTProvider;
}
