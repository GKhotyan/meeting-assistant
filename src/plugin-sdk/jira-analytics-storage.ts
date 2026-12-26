/** Host-bound capabilities. Neither keys nor size limits are supplied by Analytics. */
export interface AnalyticsRecords {
    read(record: 'binding' | 'prefs' | 'state'): unknown;
    write(record: 'binding' | 'prefs' | 'state', value: unknown): void;
}

/** Only supplied inside the isolated Analytics operation. */
export interface AnalyticsSnapshotStore {
    read(): unknown;
    replace(snapshot: unknown): void;
}

export type AnalyticsFailure = 'corrupt' | 'unsupported-schema' | 'too-large' | 'no-space' | 'namespace-mismatch'
    | 'stale' | 'access-check-required' | 'restricted' | 'durability-uncertain' | 'write-failed'
    | 'invalid-binding' | 'invalid-preferences' | 'invalid-state' | 'cancelled' | 'busy' | 'invalid-query';

export class AnalyticsError extends Error {
    constructor(readonly code: AnalyticsFailure) {
        super(code === 'too-large' ? 'Select a shorter date range.' : code);
    }
}
