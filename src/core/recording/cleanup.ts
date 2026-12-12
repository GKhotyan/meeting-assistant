import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AppError, terminal, type MeetingReader, type RecordingFile, type Session } from '../meetings/types';

export const cleanupDay = 24 * 60 * 60 * 1000;
const previewLifetime = 10 * 60 * 1000;
const mediaExtensions = {
    audio: /\.(webm|wav|mp3|m4a|ogg|flac)$/i,
    screen: /\.(mp4|webm|mkv|mov)$/i,
    screenshot: /\.(jpg|jpeg|png|webp)$/i,
};
type MediaType = RecordingFile['kind'];
const capturedScreenshot = /^screenshot-\d{6,}-\d{13}\.jpg$/;
type FileEntry = Pick<RecordingFile, 'id' | 'name' | 'kind' | 'status'>;
export interface CleanupRule {
    days: number;
    types: MediaType[];
    protectAudio: boolean;
}

export function cleanupRule(input: unknown): CleanupRule {
    const value = input as Partial<CleanupRule> | undefined;
    if (!value || typeof value.days !== 'number' || !Number.isInteger(value.days) || value.days < 1 || value.days > 3650)
        throw new AppError(400, 'Enter a whole number between 1 and 3650 days.');
    if (!Array.isArray(value.types) || !value.types.length || value.types.some(type => typeof type !== 'string' || !Object.hasOwn(mediaExtensions, type)))
        throw new AppError(400, 'Select at least one media type.');
    if (typeof value.protectAudio !== 'boolean')
        throw new AppError(400, 'Choose whether to keep audio without a transcript.');
    return { days: value.days, types: [...new Set(value.types)], protectAudio: value.protectAudio };
}

interface CleanupMeetings extends MeetingReader {
    list(): Session[];
    recordingInUse(id: string): boolean;
    deletionDirectory(id: string): string;
    deleteSession(id: string): void;
    prepareMediaCleanup(id: string, fileIds: string[]): void;
    finishMediaCleanup(id: string): void;
}
interface Candidate {
    fileId?: string;
    type: MediaType;
    path: string;
    identity: string;
    bytes: number;
}
interface Group {
    directory: string;
    id: string;
    name: string;
    endedAt?: string;
    interruptionDetectedAt?: string;
    candidates: Candidate[];
}
export interface CleanupResult {
    deletedFiles: number;
    freedBytes: number;
    skippedFiles: number;
    errors: number;
    protectedAudio?: number;
    busyMeetings?: number;
    manualReviewCount?: number;
}

export type ExternalActivity = () => Promise<ReadonlySet<string>>;

export class MediaCleanup {
    private readonly previews = new Map<string, { expiresAt: number; rule: CleanupRule; cutoff: number; groups: Group[] }>();

    constructor(private meetings: CleanupMeetings, private hasTranscript: (id: string, file: FileEntry) => boolean,
        private isBusy: (id: string) => boolean, private externalActivity: ExternalActivity = async () => new Set()) {}

    private locallyBusy(id: string) {
        return this.meetings.recordingInUse(id) || this.isBusy(id);
    }

    private externallyBusy(id: string, directory: string, external: ReadonlySet<string>) {
        return external.has(id) || external.has(basename(directory));
    }

    async deleteMeeting(id: string, removeMeetingData: (id: string) => void) {
        const directory = this.meetings.deletionDirectory(id);
        const assertIdle = () => {
            if (this.locallyBusy(id))
                throw new AppError(409, 'Wait for recording and meeting processing to finish before deleting this meeting.');
        };
        assertIdle();
        const external = await this.externalActivity();
        // Keep the final checks and both filesystem operations synchronous.
        if (this.externallyBusy(id, directory, external))
            throw new AppError(409, 'Meeting Analyzer is processing this meeting. Try again when it finishes.');
        assertIdle();
        if (directory !== this.meetings.deletionDirectory(id))
            throw new AppError(409, 'The recording folder changed. Check the recording before deleting.');
        removeMeetingData(id);
        this.meetings.deleteSession(id);
    }

    async preview(input: unknown, now = Date.now()) {
        const rule = cleanupRule(input);
        const plan = this.scan(rule, now, await this.externalActivity());
        for (const [token, record] of this.previews)
            if (record.expiresAt <= now) this.previews.delete(token);
        if (this.previews.size >= 8) this.previews.delete(this.previews.keys().next().value!);
        const token = randomUUID();
        this.previews.set(token, { ...plan, expiresAt: now + previewLifetime, rule });
        const meetings = plan.groups.map(({ id, name, endedAt, interruptionDetectedAt, candidates }) => {
            const counts = { audio: 0, screen: 0, screenshot: 0 };
            for (const candidate of candidates) counts[candidate.type]++;
            return { id, name, endedAt, interruptionDetectedAt, counts, files: candidates.length, bytes: candidates.reduce((sum, file) => sum + file.bytes, 0) };
        });
        return {
            token, cutoff: new Date(plan.cutoff).toISOString(), meetings, manualReview: plan.manualReview,
            files: meetings.reduce((sum, meeting) => sum + meeting.files, 0),
            bytes: meetings.reduce((sum, meeting) => sum + meeting.bytes, 0),
            protectedAudio: plan.protectedAudio, busyMeetings: plan.busyMeetings,
        };
    }

    async execute(token: unknown, now = Date.now()) {
        const plan = typeof token === 'string' ? this.previews.get(token) : undefined;
        if (typeof token !== 'string' || !plan || plan.expiresAt <= now)
            throw new AppError(409, 'Create a new cleanup preview and try again.');
        const external = await this.externalActivity();
        // Reject the whole confirmed batch before unlinking anything if Analyzer started since preview.
        if (plan.groups.some(group => this.externallyBusy(group.id, group.directory, external)))
            throw new AppError(409, 'Meeting Analyzer is processing a selected meeting. Create a new cleanup preview.');
        if (!this.previews.delete(token))
            throw new AppError(409, 'Create a new cleanup preview and try again.');
        return this.remove(plan.rule, plan.cutoff, plan.groups, external);
    }

    async automatic(rule: CleanupRule, now: number, current: () => boolean) {
        const external = await this.externalActivity();
        if (!current()) return;
        const plan = this.scan(rule, now, external);
        return { ...this.remove(rule, plan.cutoff, plan.groups, external),
            manualReviewCount: plan.manualReview.length,
            protectedAudio: plan.protectedAudio, busyMeetings: plan.busyMeetings };
    }

    private scan(rule: CleanupRule, now: number, external: ReadonlySet<string>) {
        const cutoff = now - rule.days * cleanupDay;
        const groups: Group[] = [];
        const manualReview: { id: string; name: string }[] = [];
        let busyMeetings = 0, protectedAudio = 0;
        for (const session of this.meetings.list()) {
            const since = retentionStart(session);
            const unknown = session.status === 'interrupted' && !Number.isFinite(since);
            if (!unknown && !(since < cutoff)) continue;
            const directory = this.directory(session.id);
            if (!directory) continue;
            const selected = session.files.filter(file => file.status === 'ready' && rule.types.includes(file.kind));
            const unlisted = rule.types.includes('screenshot') ? unlistedScreenshots(directory, session.files) : [];
            if (!selected.length && !unlisted.length) continue;
            if (unknown) {
                manualReview.push({ id: session.id, name: session.meetingName });
                continue;
            }
            if (this.locallyBusy(session.id) || this.externallyBusy(session.id, directory, external)) {
                busyMeetings++;
                continue;
            }
            const candidates: Candidate[] = [];
            for (const file of selected) {
                const candidate = inspect(directory, file);
                if (!candidate) continue;
                if (rule.protectAudio && file.kind === 'audio' && !this.hasTranscript(session.id, file)) protectedAudio++;
                else candidates.push(candidate);
            }
            candidates.push(...unlisted);
            if (candidates.length) groups.push({ directory, id: session.id, name: session.meetingName, endedAt: session.endedAt,
                interruptionDetectedAt: session.interruptionDetectedAt, candidates });
        }
        return { cutoff, groups, busyMeetings, protectedAudio, manualReview };
    }

    private directory(id: string) {
        try { return this.meetings.deletionDirectory(id); }
        catch { return undefined; }
    }

    private remove(rule: CleanupRule, cutoff: number, groups: Group[], external: ReadonlySet<string>) {
        const result: CleanupResult = { deletedFiles: 0, freedBytes: 0, skippedFiles: 0, errors: 0 };
        for (const { id, candidates } of groups) {
            const session = this.meetings.getSession(id);
            const directory = session && this.directory(id);
            if (!session || !directory || !(retentionStart(session) < cutoff) || this.locallyBusy(id) || this.externallyBusy(id, directory, external)) {
                result.skippedFiles += candidates.length;
                continue;
            }
            const files = new Map(session.files.map(file => [file.id, file]));
            const valid: Candidate[] = [];
            for (const candidate of candidates) {
                const file = candidate.fileId === undefined ? undefined : files.get(candidate.fileId);
                const name = basename(candidate.path);
                const current = candidate.fileId === undefined
                    ? inspectUnlistedScreenshot(directory, name, session.files)
                    : file && inspect(directory, file);
                if (!current || candidate.type !== current.type || candidate.path !== current.path ||
                    candidate.identity !== current.identity || (rule.protectAudio && file?.kind === 'audio' && !this.hasTranscript(id, file))) {
                    result.skippedFiles++;
                    continue;
                }
                valid.push(current);
            }
            if (!valid.length) continue;
            const manifestIds = valid.flatMap(file => file.fileId === undefined ? [] : [file.fileId]);
            try {
                if (manifestIds.length) this.meetings.prepareMediaCleanup(id, manifestIds);
            } catch {
                result.errors += valid.length;
                continue;
            }
            for (const file of valid) {
                try {
                    unlinkSync(file.path);
                    result.deletedFiles++;
                    result.freedBytes += file.bytes;
                } catch {
                    result.errors++;
                }
            }
            try { if (manifestIds.length) this.meetings.finishMediaCleanup(id); }
            catch { result.errors++; }
        }
        return result;
    }
}

// Unknown times fail closed both at preview and immediately before deletion.
function retentionStart(session: Session): number {
    if (!terminal(session.status)) return NaN;
    const end = typeof session.endedAt === 'string' ? Date.parse(session.endedAt) : NaN;
    if (session.status !== 'interrupted') return end;
    // Date.parse also accepts ambiguous values such as "0" as dates in the past.
    if (session.endedAt !== undefined && (!Number.isFinite(end) ||
        ![new Date(end).toISOString(), new Date(end).toISOString().replace('.000Z', 'Z')].includes(session.endedAt)))
        return NaN;
    const detected = session.interruptionDetectedAt;
    if (detected === undefined) return end;
    const time = typeof detected === 'string' ? Date.parse(detected) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString() !== detected) return NaN;
    return session.endedAt === undefined ? time : Math.max(time, end);
}

function inspect(directory: string, file: Omit<FileEntry, 'id'> & { id?: string }): Candidate | undefined {
    if (file.status !== 'ready' || basename(file.name) !== file.name || file.name.includes('\\') ||
        !Object.hasOwn(mediaExtensions, file.kind) || !mediaExtensions[file.kind].test(file.name)) return;
    const path = join(directory, file.name);
    try {
        const info = lstatSync(path, { bigint: true });
        if (info.isFile() && info.nlink === 1n)
            return { fileId: file.id, type: file.kind, path, bytes: Number(info.size),
                identity: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') };
    } catch { /* Missing or inaccessible. */ }
}


// An interrupted worker can leave finalized captures on disk before their manifest update.
function unlistedScreenshots(directory: string, files: readonly RecordingFile[]) {
    const listed = new Set(files.map(file => file.name));
    try {
        return readdirSync(directory).flatMap(name => {
            const candidate = capturedScreenshot.test(name) && !listed.has(name)
                ? inspect(directory, { kind: 'screenshot', status: 'ready', name }) : undefined;
            return candidate ? [candidate] : [];
        });
    } catch { return []; }
}

function inspectUnlistedScreenshot(directory: string, name: string, files: readonly RecordingFile[]) {
    if (capturedScreenshot.test(name) && !files.some(file => file.name === name))
        return inspect(directory, { kind: 'screenshot', status: 'ready', name });
}
