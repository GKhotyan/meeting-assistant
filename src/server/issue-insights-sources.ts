import { basename, join } from 'node:path';
import type { Controller } from '../core/meetings/controller';
import type { Session } from '../core/meetings/types';
import type { Access, Current, Input, Source } from '../infrastructure/storage/issue-insights/contracts';
import { ensure, StorageError } from '../infrastructure/storage/issue-insights/errors';
import { digest, id } from '../infrastructure/storage/issue-insights/validation';
import type { InsightContext } from './issue-insights-context';
import { readSource, transcriptFile, type TranscriptFile, type TranscriptVersion } from './issue-insights-transcript';

type Rule = { id: string; projectId?: string | null; revision?: string };
type Stamp = TranscriptFile & { mid: string };
type Cached = Stamp & { version: TranscriptVersion | null; contextHash?: string };
const profile = {
    extractor: 'structured-transcript-v1', model: 'none', paramsHash: digest('params'),
    promptHash: digest('prompt'), destinationHash: digest('local'),
};

function audio(session: Session, version: TranscriptVersion) {
    const { audioFile, audioFileId } = version;
    const matches = session.files.filter(f => f.kind === 'audio' &&
        (f.id === audioFileId || f.name === audioFile));
    const file = matches[0];
    const verified = matches.length === 1 && file.status === 'ready' && file.name === audioFile &&
        basename(file.name) === file.name && !file.name.includes('\\') && id(file.id) &&
        (!audioFileId || file.id === audioFileId);
    return {
        audioId: verified ? file.id : audioFileId && id(audioFileId) ? audioFileId : null,
        audioStartMs: verified && Number.isSafeInteger(file.startedAtMs) && file.startedAtMs > 0 &&
            (file.endedAtMs === undefined || file.endedAtMs >= file.startedAtMs) ? file.startedAtMs : null,
        archived: !matches.length,
    };
}

// Unlike the review token, saved freshness ignores fetch timestamps, slot,
// query revision and other metadata outside the model's source material.
export function analysisSources(anchor: string, extra: Pick<Source, 'jira' | 'frames' | 'additional'>) {
    return anchor.split(':')[0] + ':' + digest('analysis-sources',
        extra.frames?.map(({ issueKey, capturedAtMs, endCaptureMs, audioOffsetMs }) =>
            [issueKey, capturedAtMs, endCaptureMs, audioOffsetMs]),
        extra.jira?.map(({ key, summary, description, status, identity }) =>
            [key, summary, description, status, ...(identity ? [identity.id] : [])]),
        extra.additional?.issues.map(({ id, key, summary, description, status, type }) =>
            [id, key, summary, description, status, type]));
}

export class InsightSources {
    private manifests = new Map<string, { stamp: string; session: Session }>();
    private cache = new Map<string, Cached>();
    private latest?: Stamp & { source: Pick<Source, 'text' | 'segments'> };
    private revision = 0;
    private cursorRevision = 0;
    private rules = new Map<string, Rule>();

    constructor(private meetings: Pick<Controller, 'verifiedRecording' | 'projects' | 'membershipRevision' | 'recordingInUse'>,
        private schedules: () => Rule[], private deleting: Set<string>,
        private context: (access: Access) => ReturnType<InsightContext>) {}

    generation() {
        const rules = this.schedules();
        this.rules = new Map(rules.map(r => [r.id, r]));
        return digest('membership', this.meetings.membershipRevision, this.revision,
            rules.map(r => [r.id, r.projectId, r.revision]));
    }

    get pageRevision() { return this.cursorRevision; }

    invalidate(mid?: string) {
        this.revision++;
        for (const cache of [this.cache, this.manifests]) {
            if (mid) cache.delete(mid);
            else cache.clear();
        }
        if (!mid || this.latest?.mid === mid) this.latest = undefined;
    }

    private locate(access: Access, mid: string) {
        ensure(!this.deleting.has(mid) && !this.meetings.recordingInUse(mid), 'denied');
        const previous = this.manifests.get(mid);
        const { session: saved, directory, stamp } = this.meetings.verifiedRecording(mid, previous?.stamp);
        if (saved) {
            // Keep only the assignment and audio metadata, never a large screenshot manifest.
            const { id, createdAt, scheduleId, projectId, status } = saved;
            const session = { id, createdAt, scheduleId, projectId, status, meetingName: saved.meetingName,
                botName: saved.botName, files: saved.files.filter(file => file.kind === 'audio') };
            if (this.manifests.size >= 1024) this.manifests.delete(this.manifests.keys().next().value!);
            this.manifests.set(mid, { stamp, session });
        }
        const { session } = this.manifests.get(mid)!;
        const rule = session.scheduleId ? this.rules.get(session.scheduleId) : undefined;
        ensure(this.meetings.projects.resolve(session, rule).projectId === access.scope.localProject, 'denied');
        const createdMs = Date.parse(session.createdAt);
        ensure(Number.isSafeInteger(createdMs), 'denied');
        const jiraProjectKey = this.context(access).projectKey();
        const file = { mid, jiraProjectKey, ...transcriptFile(join(directory, 'transcription.json')) };
        const cached = this.cache.get(mid);
        const matches = cached?.stamp === file.stamp && cached.jiraProjectKey === jiraProjectKey;
        return { session, createdMs, file, cached: matches ? cached : undefined };
    }

    private remember(file: Stamp, version: TranscriptVersion | null) {
        const previous = this.cache.get(file.mid);
        // Point reads compare full inputs at commit and delivery. A newly discovered
        // file stamp invalidates subsequent cursors without rejecting the fresh lookup.
        if (previous && previous.stamp !== file.stamp) this.cursorRevision++;
        if (this.cache.size >= 8192) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(file.mid, { ...file, version, contextHash: previous?.contextHash });
    }

    // Only the candidate IDs from this SQL page can cause file reads. The worker
    // returns versions and bounded key lists, never a batch of transcript bodies.
    planPage(access: Access, mids: string[]) {
        const scan: Stamp[] = [];
        const checked = new Map<string, Current>();
        for (const mid of mids) {
            try {
                const { cached, file, session, createdMs } = this.locate(access, mid);
                if (!cached) scan.push(file);
                else checked.set(mid, this.snapshot(access, session, createdMs, cached.version)?.current ?? null);
            } catch { checked.set(mid, null); }
        }
        return { scan, checked, accept: (versions: (TranscriptVersion | null)[]) => {
            scan.forEach((file, i) => this.remember(file, versions[i]));
        } };
    }

    private load(file: Stamp) {
        const { transcript, version } = readSource(file);
        this.remember(file, version);
        const source = {
            text: transcript.text,
            segments: transcript.segments.map(({ start, end, text, speaker }) =>
                ({ text, speaker, startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) })),
        };
        this.latest = { ...file, source };
        return version;
    }

    private snapshot(access: Access, session: Session, createdMs: number, version: TranscriptVersion | null) {
        if (!version) return;
        const { audioId, audioStartMs, archived } = audio(session, version);
        const extra = this.context(access).saved(session.id, version.keys);
        // Keep the original audio-only version for meetings without supplemental data.
        const contextHash = extra.additional ? digest('context-with-candidates-v1', extra.screen, extra.jira, extra.additional) :
            extra.screen || extra.jira ? digest('context', extra.screen, extra.jira) : '';
        const cached = this.cache.get(session.id)!;
        if (cached.contextHash !== undefined && cached.contextHash !== contextHash) this.cursorRevision++;
        cached.contextHash = contextHash;
        const anchor = digest('audio', audioId, audioStartMs);
        const input: Input = {
            transcriptVer: version.transcriptVer, sourcesHash: contextHash ? anchor + ':' + contextHash : anchor,
            profile, coverage: 'complete',
        };
        return { current: { ...input, createdMs, analysisSources: analysisSources(anchor, extra), ...(archived && { archivedAudio: true as const }) },
            input, extra: { ...extra, audioId, audioStartMs } };
    }

    inspect(access: Access, mid: string) {
        try {
            const { session, createdMs, file, cached } = this.locate(access, mid);
            const version = cached ? cached.version : this.load(file);
            return this.snapshot(access, session, createdMs, version);
        } catch { return; }
    }

    lookup(access: Access, mid: string): Current {
        return this.inspect(access, mid)?.current ?? null;
    }

    private collect(access: Access, mid: string) {
        const { session, createdMs, file, cached } = this.locate(access, mid);
        const version = cached && this.latest?.mid === mid && this.latest.stamp === file.stamp
            ? cached.version : this.load(file);
        ensure(version, 'denied');
        const { input, extra } = this.snapshot(access, session, createdMs, version)!;
        const source = { ...this.latest!.source, ...extra };
        return { createdMs, input, source };
    }

    source(access: Access, mid: string, expected: Current): Source {
        const { input, source } = this.collect(access, mid);
        ensure(expected && expected !== 'unverified' && expected.sourcesHash === input.sourcesHash &&
            expected.transcriptVer === input.transcriptVer, 'stale');
        return source;
    }

    prepare(access: Access, mid: string) {
        try { return structuredClone(this.collect(access, mid)); }
        catch { throw new StorageError('denied'); }
    }
}
