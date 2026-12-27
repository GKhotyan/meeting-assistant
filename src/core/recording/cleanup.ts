import { recordingTemporaryName } from './usage';
import { inspectRecovery, keepFinalAudio, protectFinalAudio, sameRecovery, verifyFinalAudio, type RecoverySelection } from './recovery';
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
    protectedFinalAudio?: number;
    busyMeetings?: number;
    manualReviewCount?: number;
}

function rememberPreview<T extends { expiresAt: number }>(previews: Map<string, T>, plan: T, now: number) {
    for (const [token, record] of previews)
        if (record.expiresAt <= now) previews.delete(token);
    if (previews.size >= 8) previews.delete(previews.keys().next().value!);
    const token = randomUUID();
    previews.set(token, plan);
    return token;
}

export class MediaCleanup {
    private readonly previews = new Map<string, { expiresAt: number; rule: CleanupRule; cutoff: number; groups: Group[] }>();

    private readonly recoveryPreviews = new Map<string, {
        expiresAt: number;
        groups: { id: string; selection: RecoverySelection }[];
    }>();
    private removingRecovery = false;

    constructor(private meetings: CleanupMeetings, private hasTranscript: (id: string, file: FileEntry) => boolean,
        private isBusy: (id: string) => boolean,
        private ffmpegEnv?: () => NodeJS.ProcessEnv) {}

    private locallyBusy(id: string) {
        return this.meetings.recordingInUse(id) || this.isBusy(id);
    }

    async deleteMeeting(id: string, removeMeetingData: (id: string) => void,
        prepareRemoval?: (id: string) => Promise<void> | undefined) {
        const assertIdle = () => {
            if (this.locallyBusy(id))
                throw new AppError(409, 'Wait for recording and meeting processing to finish before deleting this meeting.');
        };
        assertIdle();
        const directory = this.meetings.deletionDirectory(id);
        assertIdle();
        const manifestStamp = () => {
            try {
                const s = lstatSync(join(directory, 'session.json'), { bigint: true });
                if (s.isFile() && s.nlink === 1n) return [s.dev, s.ino, s.ctimeNs].join('/');
            } catch { /* Treat an inaccessible file as a lost identity. */ }
            throw new AppError(409, 'The recording changed. Check the recording before deleting.');
        };
        const before = prepareRemoval && manifestStamp();
        const preparation = prepareRemoval?.(id);
        if (preparation) await preparation;
        // Recheck local activity before removing plugin data, then keep both deletions synchronous.
        assertIdle();
        if (directory !== this.meetings.deletionDirectory(id) || (preparation && before !== manifestStamp()))
            throw new AppError(409, 'The recording folder changed. Check the recording before deleting.');
        removeMeetingData(id);
        assertIdle();
        this.meetings.deleteSession(id);
    }

    async preview(input: unknown, now = Date.now()) {
        const rule = cleanupRule(input);
        const plan = this.scan(rule, now);
        const token = rememberPreview(this.previews, { ...plan, expiresAt: now + previewLifetime, rule }, now);
        const meetings = plan.groups.map(({ id, name, endedAt, interruptionDetectedAt, candidates }) => {
            const counts = { audio: 0, screen: 0, screenshot: 0 };
            for (const candidate of candidates) counts[candidate.type]++;
            return { id, name, endedAt, interruptionDetectedAt, counts, files: candidates.length, bytes: candidates.reduce((sum, file) => sum + file.bytes, 0) };
        });
        return {
            token, cutoff: new Date(plan.cutoff).toISOString(), meetings, manualReview: plan.manualReview,
            files: meetings.reduce((sum, meeting) => sum + meeting.files, 0),
            bytes: meetings.reduce((sum, meeting) => sum + meeting.bytes, 0),
            protectedAudio: plan.protectedAudio, protectedFinalAudio: plan.protectedFinalAudio, busyMeetings: plan.busyMeetings,
        };
    }

    async execute(token: unknown, now = Date.now()) {
        const plan = typeof token === 'string' ? this.previews.get(token) : undefined;
        if (typeof token !== 'string' || !plan || plan.expiresAt <= now)
            throw new AppError(409, 'Create a new cleanup preview and try again.');
        // Reject the whole confirmed batch before unlinking if a selected meeting became busy.
        if (plan.groups.some(group => this.locallyBusy(group.id)))
            throw new AppError(409, 'A selected meeting is in use. Create a new cleanup preview.');
        this.previews.delete(token);
        return this.remove(plan.rule, plan.cutoff, plan.groups);
    }

    previewRecovery(now = Date.now()) {
        const groups = [];
        const meetings = [];
        for (const session of this.meetings.list()) {
            const selection = this.recoverySelection(session);
            if (!selection) continue;
            groups.push({ id: session.id, selection });
            meetings.push({
                id: session.id, name: session.meetingName, endedAt: session.endedAt,
                files: selection.chunks.length, bytes: selection.chunks.reduce((sum, file) => sum + file.bytes, 0),
            });
        }
        const token = rememberPreview(this.recoveryPreviews, { groups, expiresAt: now + previewLifetime }, now);
        return {
            token, meetings,
            files: meetings.reduce((sum, meeting) => sum + meeting.files, 0),
            bytes: meetings.reduce((sum, meeting) => sum + meeting.bytes, 0),
        };
    }

    async executeRecovery(token: unknown, now = Date.now()) {
        const plan = typeof token === 'string' ? this.recoveryPreviews.get(token) : undefined;
        if (typeof token !== 'string' || !plan || plan.expiresAt <= now)
            throw new AppError(409, 'Create a new recovery cleanup preview and try again.');
        if (this.removingRecovery) throw new AppError(409, 'Wait for recovery cleanup to finish.');
        this.recoveryPreviews.delete(token);
        this.removingRecovery = true;
        const result: CleanupResult = { deletedFiles: 0, freedBytes: 0, skippedFiles: 0, errors: 0 };
        try {
            for (const { id, selection } of plan.groups) {
                try {
                    if (!sameRecovery(selection, this.recoverySelection(this.meetings.getSession(id))) ||
                        !await verifyFinalAudio(selection.audio.path, this.ffmpegEnv?.()) ||
                        !sameRecovery(selection, this.recoverySelection(this.meetings.getSession(id)))) {
                        result.skippedFiles += selection.chunks.length;
                        continue;
                    }
                    // No await from the last check through protection and unlinking.
                    protectFinalAudio(selection.directory, id);
                    if (!sameRecovery(selection, this.recoverySelection(this.meetings.getSession(id)))) {
                        result.skippedFiles += selection.chunks.length;
                        continue;
                    }
                } catch {
                    result.errors += selection.chunks.length;
                    continue;
                }
                for (const chunk of selection.chunks) {
                    try {
                        unlinkSync(chunk.path);
                        result.deletedFiles++;
                        result.freedBytes += chunk.bytes;
                    } catch { result.errors++; }
                }
            }
            return result;
        } finally { this.removingRecovery = false; }
    }

    private recoverySelection(session: Session | undefined) {
        if (!session || session.status !== 'completed' || this.locallyBusy(session.id)) return;
        const directory = this.directory(session.id);
        if (directory) return inspectRecovery(directory, session);
    }

    async automatic(rule: CleanupRule, now: number, current: () => boolean) {
        if (!current()) return;
        const plan = this.scan(rule, now);
        return { ...this.remove(rule, plan.cutoff, plan.groups),
            manualReviewCount: plan.manualReview.length,
            protectedAudio: plan.protectedAudio, protectedFinalAudio: plan.protectedFinalAudio, busyMeetings: plan.busyMeetings };
    }

    private scan(rule: CleanupRule, now: number) {
        const cutoff = now - rule.days * cleanupDay;
        const groups: Group[] = [];
        const manualReview: { id: string; name: string }[] = [];
        let busyMeetings = 0, protectedAudio = 0, protectedFinalAudio = 0;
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
            if (this.locallyBusy(session.id)) {
                busyMeetings++;
                continue;
            }
            const candidates: Candidate[] = [];
            for (const file of selected) {
                const candidate = inspect(directory, file);
                if (!candidate) continue;
                if (keepFinalAudio(directory, file)) protectedFinalAudio++;
                else if (rule.protectAudio && file.kind === 'audio' && !this.hasTranscript(session.id, file)) protectedAudio++;
                else candidates.push(candidate);
            }
            candidates.push(...unlisted);
            if (candidates.length) groups.push({ directory, id: session.id, name: session.meetingName, endedAt: session.endedAt,
                interruptionDetectedAt: session.interruptionDetectedAt, candidates });
        }
        return { cutoff, groups, busyMeetings, protectedAudio, protectedFinalAudio, manualReview };
    }

    private directory(id: string) {
        try { return this.meetings.deletionDirectory(id); }
        catch { return undefined; }
    }

    private remove(rule: CleanupRule, cutoff: number, groups: Group[]) {
        const result: CleanupResult = { deletedFiles: 0, freedBytes: 0, skippedFiles: 0, errors: 0 };
        for (const { id, directory: selectedDirectory, candidates } of groups) {
            const session = this.meetings.getSession(id);
            const directory = session && this.directory(id);
            if (!session || !directory || !(retentionStart(session) < cutoff) || this.locallyBusy(id) || directory !== selectedDirectory) {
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
                    candidate.identity !== current.identity || (file && keepFinalAudio(directory, file)) || (rule.protectAudio && file?.kind === 'audio' && !this.hasTranscript(id, file))) {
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
            // The journal and any transcript checks must not authorize deletion of a replacement.
            if (this.locallyBusy(id) || this.directory(id) !== directory) {
                result.skippedFiles += valid.length;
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
    if (file.status !== 'ready' || recordingTemporaryName.test(file.name) || basename(file.name) !== file.name || file.name.includes('\\') ||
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
