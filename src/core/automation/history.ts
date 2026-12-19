export interface SelectedStep {
    id: string;
    choice?: string;
}

export interface StepSettings {
    provider?: string;
    model?: string;
    effort?: string;
    language?: string;
    diarize?: boolean;
    instructionsRevision?: string;
    connectionRevision?: string;
    maxAttempts?: number;
    retryPolicy?: string;
}

export interface StepHistory extends SelectedStep, StepSettings {
    status: 'planned' | 'not_started' | 'running' | 'completed' | 'failed' | 'interrupted';
    startedAt?: string;
    endedAt?: string;
}
