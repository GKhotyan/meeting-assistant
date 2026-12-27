import { basename, join } from 'node:path';
import type { Controller } from '../core/meetings/controller';
import type { Session } from '../core/meetings/types';
import type { Access, Current, Input, Source } from '../infrastructure/storage/issue-insights/contracts';
import { ensure } from '../infrastructure/storage/issue-insights/errors';
import { digest, id } from '../infrastructure/storage/issue-insights/validation';
import { readSource, transcriptFile, type TranscriptFile, type TranscriptVersion } from './issue-insights-transcript';

type Rule = { id: string; projectId?: string | null; revision?: string };
type Stamp = TranscriptFile & { mid: string };
type Cached = Stamp & { version: TranscriptVersion | null };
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

export class InsightSources {
    private manifests = new Map<string, { stamp: string; session: Session }>();
    private cache = new Map<string, Cached>();
    private latest?: Stamp & { source: Source };
    private revision = 0;
    private cursorRevision = 0;
    private rules = new Map<string, Rule>();

    constructor(private meetings: Pick<Controller, 'verifiedRecording' | 'projects' | 'membershipRevision' | 'recordingInUse'>,
        private schedules: () => Rule[], private deleting: Set<string>) {}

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
        const file = { mid, ...transcriptFile(join(directory, 'transcription.json')) };
        const cached = this.cache.get(mid);
        return { session, createdMs, file, cached: cached?.stamp === file.stamp ? cached : undefined };
    }

    private remember(file: Stamp, version: TranscriptVersion | null) {
        const previous = this.cache.get(file.mid);
        // Point reads compare full inputs at commit and delivery. A newly discovered
        // file stamp invalidates subsequent cursors without rejecting the fresh lookup.
        if (previous && previous.stamp !== file.stamp) this.cursorRevision++;
        if (this.cache.size >= 8192) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(file.mid, { ...file, version });
    }

    // Only the candidate IDs from this SQL page can cause file reads. The worker
    // returns fingerprints, never a batch of transcript bodies.
    planPage(access: Access, mids: string[]) {
        const scan: Stamp[] = [];
        const checked = new Map<string, Current>();
        for (const mid of mids) {
            try {
                const { cached, file, session, createdMs } = this.locate(access, mid);
                if (!cached) scan.push(file);
                else checked.set(mid, this.current(session, createdMs, cached.version));
            } catch { checked.set(mid, null); }
        }
        return { scan, checked, accept: (versions: (TranscriptVersion | null)[]) => {
            scan.forEach((file, i) => this.remember(file, versions[i]));
        } };
    }

    private load(file: Stamp, session: Session) {
        const { transcript, version } = readSource(file);
        this.remember(file, version);
        const { audioId, audioStartMs } = audio(session, version);
        const source = {
            audioId, audioStartMs, text: transcript.text,
            segments: transcript.segments.map(({ start, end, text }) =>
                ({ text, startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) })),
        };
        this.latest = { ...file, source };
        return version;
    }

    private current(session: Session, createdMs: number, version: TranscriptVersion | null): Current {
        if (!version) return null;
        const { audioId, audioStartMs, archived } = audio(session, version);
        return {
            transcriptVer: version.transcriptVer, sourcesHash: digest('audio', audioId, audioStartMs),
            profile, coverage: 'complete', createdMs, ...(archived && { archivedAudio: true }),
        };
    }

    lookup(access: Access, mid: string): Current {
        try {
            const { session, createdMs, file, cached } = this.locate(access, mid);
            const version = cached ? cached.version : this.load(file, session);
            return this.current(session, createdMs, version);
        } catch { return null; }
    }

    source(access: Access, mid: string): Source {
        const { session, file } = this.locate(access, mid);
        if (this.latest?.mid !== mid || this.latest.stamp !== file.stamp) this.load(file, session);
        const { audioId, audioStartMs } = audio(session, this.cache.get(mid)!.version!);
        return { ...this.latest!.source, audioId, audioStartMs };
    }

    prepare(access: Access, mid: string) {
        const current = this.lookup(access, mid);
        ensure(current && current !== 'unverified' && current.createdMs !== undefined, 'denied');
        const { createdMs, archivedAudio, ...input } = current;
        return structuredClone({ createdMs, input: input satisfies Input, source: this.source(access, mid) });
    }
}
