export type Id = string
export type Ms = number
export type Hash = string
export type Scope = {
    localProject: Id; site: string; jiraProject: Id; connectionId: Hash; scopeRev: Id
}
export type Access = {
    scope: Scope; ticket: Id; activation: Id; checkedMs: Ms; bindingRev: Id
} & (
    | { mid: Id; accessRev?: never; snapshotRev?: never; criteriaRev?: never }
    | { mid?: never; accessRev: Id; snapshotRev: Id; criteriaRev: string }
)
export type Op = { access: Access; signal: AbortSignal }
export type MeetingKey = Op & { mid: Id }
export type IssueKey = Op & { issueId: Id }
export type Kind = 'blocker' | 'dependency' | 'decision' | 'risk' | 'requirement_change' |
    'clarification' | 'progress' | 'resolution' | 'open_question' | 'action_item' | 'other'
export type Link =
    | { link: 'verified'; issueId: Id; verifiedKey: string; checkedMs: Ms; method: 'direct' | 'manual' }
    | {
        link: 'candidate' | 'ambiguous' | 'rejected'; issueId: null; verifiedKey: null
        checkedMs: null; method: 'hint' | 'manual'
    }
export type Range = { firstChar: number; endChar: number; segment: number | null }
export type Locator =
    | ({ channel: 'transcript'; basis?: {
        match: 'explicit' | 'semantic' | 'screen' | 'ambiguous'; key: string
    } } & Range)
    | { channel: 'screen'; frameRef: Id; sourceVersion: Hash }
    | { channel: 'summary'; firstChar: number; endChar: number; sourceVersion: Hash }
export type Mention = {
    ref: Id; spelling: string; role: 'mention' | 'display' | 'discussion'
    locator: Locator; resolution: Link
}
export type Evidence = Range & {
    quote: string; audioId: Id | null; startMs: Ms | null; endMs: Ms | null; audioStartMs: Ms | null
}
export type Fact = {
    kind: Kind; body: string; certainty: 'reported' | 'possible' | 'unclear'
    state: 'active' | 'resolved' | 'unknown' | null; category: string | null; episodeId: Id | null
    eventMs: Ms | null; eventBasis: string | null
}
export type Observation = Fact & {
    oid: Id; ref: Id; origin: 'rule' | 'model' | 'manual' | 'synthetic'
    evidence: readonly [Evidence, ...Evidence[]]
}
export type Profile = {
    extractor: string; promptHash: Hash; model: string; paramsHash: Hash; destinationHash: Hash
}
export type Input = {
    // Legacy audio hash, optionally followed by ':' and the saved context hash.
    transcriptVer: Hash; sourcesHash: string; profile: Profile
    coverage: 'complete' | 'partial'
}
export type Packet = { mentions: readonly Mention[]; observations: readonly Observation[] }
export type Failure = 'invalid' | 'stale' | 'denied' | 'io' | 'space' | 'timeout' | 'unknown'
export type Attempt = {
    seq: number; run: Id; inputHash: Hash; transcriptVer: Hash; profileHash: Hash
    baseEdit: number; startedMs: Ms; endedMs: Ms | null; error: Failure | null
    status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
}
export type ResultMeta = Input & {
    run: Id; seq: number; savedMs: Ms; outputHash: Hash; inputHash: Hash; format: 1
}
export type Saved = ResultMeta & Packet & { mid: Id; createdMs: Ms }
export type Patch =
    | { target: 'link'; value: Link }
    | { target: 'fact'; value: Fact }
export type Correction = {
    cid: Id; anchor: Hash; baseRun: Id; transcriptVer: Hash; editRev: number
    editedMs: Ms; patch: Patch; disposition: 'applied' | 'pending' | 'superseded'
}
export type Fresh =
    | { state: 'missing' | 'current' }
    | { state: 'stale'; reasons: readonly ('transcript' | 'sources' | 'profile' | 'coverage' | 'review')[] }
    | { state: 'unavailable'; reason: 'source' | 'unverified' }
export type ObservationCounts = {
    observations: number; issues: number; unlinked: number; blockers: number; decisions: number; risks: number
}
export type Processing = {
    rev: number; editRev: number; latest: Attempt | null; saved: ResultMeta | null
    fresh: Fresh; pendingCorrections: number; counts?: ObservationCounts
}
export type Detail = Processing & {
    original: Saved | null
    effective: {
        mentions: readonly (Mention & { anchor: Hash })[]
        observations: readonly (Observation & { anchor: Hash; review: boolean })[]
    } | null
    corrections: readonly Correction[]
}
export type MeetingObservation = Pick<Fact, 'kind' | 'body' | 'certainty'> & {
    atMs: number | null
    evidence: { quote: string; atMs: number | null }[]
}
export type MeetingObservations = {
    saved: ResultMeta | null; editRev: number; fresh: Fresh; limited: boolean
    groups: { issueId: Id | null; observations: MeetingObservation[] }[]
}
export type Guard = { expectedRev: number; expectedEdit: number }
export type Begin = MeetingKey & Guard & {
    createdMs: Ms; input: Input; run: Id; force: boolean
}
export type Begun =
    | { action: 'reuse'; saved: ResultMeta }
    | { action: 'started' | 'existing'; attempt: Attempt; rev: number }
export type Publish = MeetingKey & Guard & {
    run: Id; input: Input; packet: Packet; expectedPreviousRun: Id | null
}
export type Published = { action: 'inserted' | 'replaced' | 'existing'; saved: ResultMeta; rev: number }
export type Stop = {
    mid: Id; scope: Scope; run: Id
    status: 'cancelled' | 'failed' | 'interrupted'; error: Failure | null
}
export type Edit = MeetingKey & Guard & { cid: Id; anchor: Hash; baseRun: Id; patch: Patch }
export type Window = { fromMs: Ms; toMs: Ms }
export type Filter = {
    period?: Window; clock?: 'meeting' | 'speech'; kinds?: readonly Kind[]
    certainty?: Fact['certainty']; state?: NonNullable<Fact['state']>
    category?: string; includeStale?: boolean
}
export type Paging = { cursor?: string; limit?: number }
export type Search = Paging & (Filter | ({ meetingView: true } & { [K in keyof Filter]?: never }))
export type Row = Observation & {
    mid: Id; createdMs: Ms; spokenMs: Ms | null; issueId: Id; spelling: string
    run: Id; transcriptVer: Hash; extractor: string; editRev: number; corrected: boolean
    fresh: Fresh; coverage: Input['coverage']
}
export type IssueMatch = { mid: Id; createdMs: Ms; issueId: Id; fresh: Fresh }
export type Pair = IssueMatch & { roles: readonly Mention['role'][]; occurrences: number }
export type Coverage = {
    completeness: 'partial' | 'complete' | 'unknown'; checkedMs: Ms
    eligibleMeetings: number | null; processedMeetings: number | null
}
export type Page<T> = { items: readonly T[]; next: string | null; coverage: Coverage }
export type ErrorCode = 'incomplete' | 'invalid' | 'missing' | 'unsupported' | 'disabled' | 'denied' | 'stale' |
    'cursor' | 'conflict' | 'busy' | 'cancelled' | 'too-large' | 'space' | 'corrupt' | 'io' |
    'uncertain' | 'read-only' | 'stopping'
export type Reply<T> = Promise<{ ok: true; value: T } | { ok: false; code: ErrorCode }>
export type Check = MeetingKey & { current: Input | null }
export type Admin = { signal: AbortSignal }
export interface InsightsStore {
    beginAttempt(p: Begin): Reply<Begun>
    finishUnsuccessful(p: Stop): Reply<Attempt>
    saveMeetingResult(p: Publish): Reply<Published>
    getMeetingResult(p: MeetingKey): Reply<Detail>
    getMeetingObservations(p: MeetingKey): Reply<MeetingObservations>
    getProcessingState(p: MeetingKey & { view?: true }): Reply<Processing>
    checkFreshness(p: Check): Reply<Fresh>
    getIssueHistory(p: IssueKey & Search): Reply<Page<Row>>
    getIssueInsightMatches(p: Op & Paging & { issueIds: readonly Id[] }): Reply<Page<IssueMatch>>
    getIssueMeetings(p: IssueKey & Paging & { period?: Window; discussionOnly?: boolean }): Reply<Page<Pair>>
    getIssuesByMeeting(p: MeetingKey & Paging): Reply<Page<Pair>>
    saveManualCorrection(p: Edit): Reply<Correction>
    deleteMeetingData(p: Admin & { mid: Id }): Reply<{ deletedPartitions: number }>
    rebuildIndex(p: Admin): Reply<{ integrity: 'ok'; schema: 1 }>
    checkIntegrity(p: Admin): Reply<{ integrity: "ok"; schema: 1 }>
    backup(p: Admin & { destination: string }): Reply<{ integrity: "ok"; schema: 1 }>
    close(): Promise<void>
}
export type InsightsReader = Pick<InsightsStore, 'getIssueHistory' | 'getIssueMeetings' | 'getIssuesByMeeting'>

// Only the host supplies this ephemeral snapshot. No transcript is persisted.
export type Source = {
    additional?: {
        sourceVersion: string; origin: 'start' | 'manual'; mode: 'jql' | 'statuses'; receivedAt: string;
        coverage: 'Partial' | 'Completed';
        issues: readonly {
            id: string; key: string; summary: string; description: string; descriptionTruncated?: true;
            statusId: string; status: string; type: string; updatedAt?: string;
        }[];
    };
    text: string;
    segments: readonly { text: string; startMs: number; endMs: number; speaker?: number }[];
    audioId: string | null;
    audioStartMs: number | null;
    summary?: { sourceVersion: Hash; text: string };
    screen?: { processed: number; total: number; sourceVersion: Hash };
    frames?: readonly {
        frameRef: Id; sourceVersion: Hash; issueKey: string; capturedAtMs?: Ms; endCaptureMs?: Ms; audioOffsetMs?: Ms;
    }[];
    jira?: readonly {
        identity?: { id: string; checkedMs: number };
        source: 'transcript' | 'ai-screen-analysis'; key: string; summary: string; status: string | null;
        description: string; descriptionTruncated?: boolean;
    }[];
};
// Media cleanup can remove the audio anchor independently of saved context.
export type Current = (Input & { archivedAudio?: true; createdMs?: number; analysisSources?: string }) | 'unverified' | null;
export type Operation = Exclude<keyof InsightsStore, 'close'>;
export type Args<K extends Operation> = Omit<Parameters<InsightsStore[K]>[0], 'signal'>;
export type Command = { [K in Operation]: { op: K; p: Args<K> } }[Operation];
export type Context = {
    generation: string; issueIds: string[]; issueKeys?: [string, string][]; writeIds?: string[]; current?: Current; source?: Source; now: number;
};
export type Request = { id: number; command: Command; context: Context };
export type Candidate = { item: IssueMatch; meta: ResultMeta; pending: boolean };
export type Batch = { candidates: Candidate[]; next: string | null };
export type Output = Begun | Published | Attempt | Processing | Detail | MeetingObservations | Fresh | Correction | Batch |
{ deletedPartitions: number } | { integrity: 'ok'; schema: 1 };
export type Response =
    | { type: 'ready' }
    | { type: 'error'; code: ErrorCode }
    | { type: 'commit'; id: number; gate: Int32Array }
    | { type: 'result'; value: Output };
