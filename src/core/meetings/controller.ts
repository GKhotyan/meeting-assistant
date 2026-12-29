import { defaultRecordingSpace, checkRecordingSpace, recordingCapacity, recordingStorageFault, type RecordingSpacePolicy } from "../recording/space";
import { readJsonFile, readOptionalJsonFile, readRegularFile } from '../read-file';
import { loadConfiguration, restoreAndRestart } from '../configuration-load';
import { Projects } from '../projects/projects';
import { writeJsonAtomic } from '../write-json';
import { DomainEvents } from '../events/bus';
import type { PluginEventType } from '../../plugin-sdk/events';
export interface MeetingAccountStore {
    connectionSession(): unknown;
    session(): unknown;
    recoveryAccount(): {
        revision?: string;
    } | undefined;
    saveRecovered(account: {
        revision?: string;
    }, state: unknown): boolean;
    markExpired(): void;
}
const guest: MeetingAccountStore = { connectionSession: () => undefined, session: () => undefined, recoveryAccount: () => undefined, saveRecovered: () => false, markExpired: () => { } };
import { chmodSync, constants, openSync, closeSync, fstatSync, lstatSync, realpathSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Session, Status, StartInput, AppError, terminal, RecordingMode, ConnectionAttempt } from "./types";
import { summaryPrompt, DEFAULT_SUMMARY_PROMPT } from "../summary/prompt";
import { redact } from "../../infrastructure/security/redact";
export interface Worker extends EventEmitter {
    send(message: unknown): unknown;
    kill(signal?: NodeJS.Signals): unknown;
}
function recordingMode(value: unknown): RecordingMode {
    if (value === undefined)
        return "video";
    if (value === "video" || value === "screenshots" || value === "audio")
        return value;
    throw new AppError(400, "Choose video, screenshots, or audio only");
}
export function validateInput(input: StartInput): StartInput {
    if (typeof input?.botName !== "string" ||
        !input.botName.trim() ||
        input.botName.trim().length > 100)
        throw new AppError(400, "Bot name must contain 1 to 100 characters");
    const meetingName = input.meetingName === undefined ? "Meeting" : input.meetingName;
    if (typeof meetingName !== "string" || !meetingName.trim() || meetingName.trim().length > 100)
        throw new AppError(400, "Meeting name must contain 1 to 100 characters");
    let url: URL;
    try {
        url = new URL(input.meetingUrl);
    }
    catch {
        throw new AppError(400, "A Zoom meeting link is required");
    }
    if (url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !(url.hostname === "zoom.us" || url.hostname.endsWith(".zoom.us")) ||
        !/^\/(?:j\/\d{9,11}|wc\/(?:join\/)?\d{9,11}(?:\/join)?)\/?$/.test(url.pathname))
        throw new AppError(400, "Use a standard HTTPS meeting link on zoom.us");
    return { meetingUrl: url.href, botName: input.botName.trim(), meetingName: meetingName.trim(), recordingMode: recordingMode(input.recordingMode), summaryPrompt: summaryPrompt(input.summaryPrompt) };
}
function folderPrefix(name: string) {
    const safe = name.normalize("NFKC").replace(/[^\p{L}\p{M}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "") || "Meeting";
    let prefix = "";
    for (const character of safe) {
        if (Buffer.byteLength(prefix + character) > 180)
            break;
        prefix += character;
    }
    return prefix;
}
function attemptSnapshot(value: unknown): ConnectionAttempt[] | undefined {
    if (!Array.isArray(value) || value.length < 1 || value.length > 4)
        return;
    const date = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
    const result: ConnectionAttempt[] = [];
    for (const [index, attempt] of value.entries()) {
        if (!attempt || attempt.number !== index + 1 || !date(attempt.startedAt) ||
            !["connecting", "connected", "failed", "cancelled"].includes(attempt.outcome) ||
            (attempt.endedAt !== undefined && !date(attempt.endedAt)) ||
            (attempt.error !== undefined && typeof attempt.error !== "string"))
            return;
        result.push({ number: attempt.number, startedAt: attempt.startedAt,
            endedAt: attempt.endedAt, outcome: attempt.outcome,
            error: attempt.error === undefined ? undefined : redact(attempt.error) });
    }
    return result;
}
function finishConnectingAttempts(s: Session, outcome: "failed" | "cancelled", error?: string) {
    for (const attempt of s.attempts ?? []) {
        if (attempt.outcome !== "connecting")
            continue;
        attempt.outcome = outcome;
        attempt.endedAt = new Date().toISOString();
        if (error)
            attempt.error = redact(error);
    }
}
const maxSessionBytes = 32 * 1024 * 1024;
const recoveryWarning = "Could not save meeting recovery. This meeting is read-only. Check disk space and folder permissions, then restart the server.";
const storageWarning = "Could not save the latest meeting status. Check available disk space and recording folder permissions.";

function beforeCapture(status: Status) {
    return status === "queued" || status === "joining" || status === "waiting" || status === "retrying";
}

function applyProgress(s: Session, m: any): boolean {
    if (m?.type === "name_warning" && typeof m.detail === "string") {
        s.nameWarning = redact(m.detail);
        return true;
    }
    if (m?.type === "attempts") {
        const attempts = attemptSnapshot(m.attempts);
        if (!attempts)
            return false;
        // Connection history can still arrive after capture starts or Stop is requested.
        s.attempts = attempts;
        if (beforeCapture(s.status)) {
            delete s.error;
            delete s.nextRetryAt;
            if (typeof m.nextRetryAt === "string" && Number.isFinite(Date.parse(m.nextRetryAt))) {
                s.nextRetryAt = m.nextRetryAt;
                s.status = "retrying";
            }
            else if (["connecting", "connected"].includes(attempts.at(-1)!.outcome)) {
                s.status = "joining";
            }
        }
        return true;
    }
    if (m?.type !== "status")
        return false;
    const next = m.status;
    if (next === "joining" || next === "waiting") {
        // Zoom admission and reconnect callbacks describe the connection, not capture.
        if (!beforeCapture(s.status)) return false;
    } else if (next === "recording") {
        if (!beforeCapture(s.status) && s.status !== "recording") return false;
    } else if (next !== "stopping") {
        return false;
    }

    s.status = next;
    if (typeof m.detail === "string")
        s.error = redact(m.detail);
    if (next === "recording")
        delete s.error;
    if (next === "recording" || next === "stopping")
        delete s.nextRetryAt;
    return true;
}

function directoryIdentity(path: string) {
    const stat = lstatSync(path, { bigint: true });
    return { path, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':') };
}

function validManifestFields(s: Session) {
    return typeof s.createdAt === "string" && Array.isArray(s.files) &&
        s.files.every(f => f && typeof f.name === "string" && typeof f.id === "string") &&
        (terminal(s.status) || ["queued", "joining", "waiting", "retrying", "recording", "stopping"].includes(s.status));
}

// Read only. Never run startup recovery or reconcile a journal to establish ownership.
function readMatchingManifest(directory: string, session: Session, knownStamp?: string) {
    const path = join(directory, "session.json");
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return;
    const stamp = [before.dev, before.ino, before.ctimeNs, before.mtimeNs, before.size, before.mode].join('/');
    if (knownStamp === stamp) return { stamp, session: undefined };
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== before.dev || stat.ino !== before.ino ||
            stat.size > 32n * 1024n * 1024n) return;
        const manifest: Session = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)));
        if (manifest?.id !== session.id || manifest.createdAt !== session.createdAt ||
            manifest.projectId !== session.projectId || manifest.scheduleId !== session.scheduleId ||
            !validManifestFields(manifest) || !terminal(manifest.status)) return;
        const after = lstatSync(path, { bigint: true });
        if (after.dev === stat.dev && after.ino === stat.ino && after.ctimeNs === stat.ctimeNs &&
            before.ctimeNs === stat.ctimeNs) return { stamp, session: manifest };
    } finally {
        closeSync(fd);
    }
}

const defaultSettings = () => ({ botName: "Engineering Assistant", recordingMode: "video" as RecordingMode });

export function readRecordingSettings(root: string) {
    return loadConfiguration({ file: 'settings.json', subsystem: 'Recording', recovery: restoreAndRestart },
        () => readOptionalJsonFile(join(root, 'settings.json'), 1024 * 1024), value => {
            if (value === undefined) return defaultSettings();
            const settings = value as Partial<ReturnType<typeof defaultSettings>> | null;
            if (!settings || typeof settings.botName !== 'string' || !settings.botName.trim() || settings.botName.trim().length > 100)
                throw Error();
            return { botName: settings.botName, recordingMode: recordingMode(settings.recordingMode) };
        });
}

interface RecordingStorage {
    policy?: RecordingSpacePolicy;
    available?: (directory: string) => number;
    settings?: ReturnType<typeof defaultSettings>;
    readOnly?: string;
}

export class Controller {
    // Older schedules only identified compatible profiles by ID.
    profileVersion?: (id: string) => string | undefined;
    // Capture the rule at launch. Persist its intent before the completed manifest, then authorize once.
    prepareAutomation?: (id: string, scheduleId: string) => { persist(): (() => void) | undefined } | undefined;
    private publish(type: PluginEventType, id: string) { try {
        void this.events.dispatch({ type, meetingId: id, occurredAt: new Date().toISOString() }).catch(() => { });
    }
    catch { } }
    private readonly recordingsRoot: string;
    private sessions = new Map<string, Session>();
    private recordingDirectories = new Map<string, ReturnType<typeof directoryIdentity>>();
    private duplicateIds = new Map<string, number>();
    private detailVersions = new Map<string, string>();
    private pendingRecovery = new Set<string>();
    private unsaved = new Set<string>();
    private accepting = true;
    private active?: { id: string; stop: () => void; exited: Promise<void> };
    private config: ReturnType<typeof defaultSettings>;
    get readOnly() { return this.recordingStorage.readOnly; }
    constructor(readonly root: string, private spawnWorker: (dir: string) => Worker, private accounts: () => MeetingAccountStore = () => guest, readonly events = new DomainEvents(), readonly projects = new Projects(root), private readonly recordingStorage: RecordingStorage = {}) {
        this.config = recordingStorage.settings ?? (this.readOnly ? defaultSettings() : readRecordingSettings(root));
        const archive = join(root, "recordings");
        if (this.readOnly) {
            this.accepting = false;
            if (!lstatSync(archive, { throwIfNoEntry: false })) {
                this.recordingsRoot = archive;
                return;
            }
        } else mkdirSync(archive, { recursive: true, mode: 0o700 });
        this.recordingsRoot = realpathSync(archive);
        const pending: { directory: string; session: Session }[] = [];
        const counts = new Map<string, number>();
        for (const entry of readdirSync(this.recordingsRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() && !entry.isSymbolicLink())
                continue;
            let problem = "unsafe or inaccessible recording directory";
            try {
                const directory = this.checkedDirectory(join(this.recordingsRoot, entry.name));
                const file = join(directory, "session.json");
                problem = "session.json is inaccessible or is not a regular file";
                const stat = lstatSync(file, { throwIfNoEntry: false });
                if (!stat)
                    continue;
                if (!stat.isFile())
                    throw new Error();
                const contents = readRegularFile(file, maxSessionBytes);
                problem = "invalid JSON in session.json";
                const s: Session = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents));
                problem = "invalid fields in session.json";
                if (!s || typeof s.id !== "string" || !/^[a-zA-Z0-9-]+$/.test(s.id))
                    throw new Error();
                // Even a damaged manifest can claim an otherwise valid meeting ID.
                const count = (counts.get(s.id) ?? 0) + 1;
                counts.set(s.id, count);
                if (count > 1) this.duplicateIds.set(s.id, count);
                if (!validManifestFields(s))
                    throw new Error();
                pending.push({ directory, session: s });
            } catch {
                const reference = entry.name.match(/(?:^|_)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i)?.[1]
                    ?? "folder-sha256=" + createHash("sha256").update(entry.name).digest("hex").slice(0, 16);
                console.warn(`Skipped recording ${reference}: ${problem}`);
            }
        }
        // Recovery and cleanup can write files. Wait until all IDs are known.
        for (const { directory, session: s } of pending) {
            if (this.duplicateIds.has(s.id)) continue;
            try {
                s.meetingName ||= "Meeting";
                if (!terminal(s.status)) {
                    delete s.nextRetryAt;
                    finishConnectingAttempts(s, "cancelled");
                    s.status = "interrupted";
                    s.error = "The worker exited before recording finished";
                    if (!this.readOnly) {
                        try {
                            s.interruptionDetectedAt = new Date().toISOString();
                            this.writeSession(directory, s);
                        } catch {
                            // Only the persisted detection time may start a retention period.
                            delete s.interruptionDetectedAt;
                            this.pendingRecovery.add(s.id);
                            console.warn("Could not save recovery for meeting " + s.id);
                        }
                    }
                }
                if (!this.recoveryPending(s.id)) {
                    try {
                        this.reconcileMediaCleanup(s, directory);
                    } catch {
                        this.pendingRecovery.add(s.id);
                        console.warn('Could not reconcile media cleanup for meeting ' + s.id);
                    }
                }
                this.recordingDirectories.set(s.id, directoryIdentity(this.checkedDirectory(directory)));
                this.sessions.set(s.id, s);
            } catch {
                console.warn(`Skipped recording ${s.id}: cannot load recording directory or session state`);
            }
        }
    }
    private checkedDirectory(directory: string) {
        try {
            if (lstatSync(directory).isDirectory() && dirname(realpathSync(directory)) === this.recordingsRoot)
                return directory;
        } catch { /* Missing or inaccessible directory. */ }
        throw new AppError(404, "Session not found");
    }
    recoveryPending(id: string) { return !!this.readOnly || this.pendingRecovery.has(id); }
    recoveryWarning(id: string) { return this.readOnly ?? (this.pendingRecovery.has(id) ? recoveryWarning : undefined); }
    assertWritable(id: string) {
        if (this.recoveryPending(id)) throw new AppError(409, recoveryWarning);
    }
    private writeSession(directory: string, session: Session, durable = false) {
        writeJsonAtomic(join(this.checkedDirectory(directory), "session.json"), session, {
            maxBytes: maxSessionBytes, durable,
        });
    }
    private save(s: Session) {
        this.assertWritable(s.id);
        this.detailVersions.delete(s.id);
        this.writeSession(this.getSessionDirectory(s.id), s, s.status === "completed" && !!(s.scheduleId || s.summaryScheduleId));
        this.unsaved.delete(s.id);
    }
    private saveWorkerState(s: Session) {
        try {
            this.save(s);
            return true;
        } catch {
            if (!this.unsaved.has(s.id))
                console.warn("Could not save meeting status for " + s.id);
            this.unsaved.add(s.id);
            return false;
        }
    }
    private snapshot(s: Session) {
        const copy = structuredClone(s);
        if (this.pendingRecovery.has(s.id))
            copy.error = [copy.error, recoveryWarning].filter(Boolean).join(" ");
        if (this.unsaved.has(s.id))
            copy.error = [copy.error, storageWarning].filter(Boolean).join(" ");
        return copy;
    }
    recordingConflicts() {
        return Array.from(this.duplicateIds, ([id, folders]) => ({ id, folders }));
    }
    private assertUnambiguous(id: string) {
        if (this.duplicateIds.has(id))
            throw new AppError(409, "Multiple recording folders have this meeting ID. Resolve the duplicate before continuing.");
    }
    getSessionDirectory(id: string) {
        this.assertUnambiguous(id);
        if (!/^[a-zA-Z0-9-]+$/.test(id))
            throw new AppError(404, "Session not found");
        return this.checkedDirectory(this.recordingDirectories.get(id)?.path ?? join(this.recordingsRoot, id));
    }
    get recordingReserveBytes() {
        const policy = this.recordingStorage.policy ?? defaultRecordingSpace;
        return policy.minimumFreeBytes + policy.finalizationReserveBytes;
    }
    recordingCapacity() {
        return recordingCapacity(this.recordingsRoot, this.recordingStorage.available, this.recordingStorage.policy);
    }
    settings() {
        return { ...this.config };
    }
    setSettings(value: {
        botName: string;
        recordingMode?: RecordingMode;
    }) {
        if (this.readOnly) throw new AppError(503, this.readOnly);
        const botName = validateInput({
            meetingUrl: "https://zoom.us/j/12345678901",
            botName: value?.botName,
        }).botName;
        const next = { botName, recordingMode: recordingMode(value.recordingMode ?? this.config.recordingMode) };
        writeJsonAtomic(join(this.root, "settings.json"), next);
        this.config = next;
        return this.settings();
    }
    hasSession(id: string) {
        this.assertUnambiguous(id);
        return this.sessions.has(id);
    }
    // Project before cloning so frame manifests never enter the polling path.
    cardInputs() {
        return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .map(({ id, meetingName, botName, status, createdAt, nextRetryAt, scheduleId, summaryScheduleId, summaryPrompt }) => {
                let detailVersion = this.detailVersions.get(id);
                if (!detailVersion) {
                    detailVersion = randomUUID();
                    this.detailVersions.set(id, detailVersion);
                }
                return { id, meetingName, botName, status, createdAt, nextRetryAt, detailVersion,
                    recoveryWarning: this.recoveryWarning(id),
                    scheduleId: scheduleId ?? summaryScheduleId, summaryPrompt };
            });
    }
    list() {
        return [...this.sessions.values()]
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .map((s) => this.snapshot(s));
    }
    projectHistory(projectId: string, rules: ReadonlyMap<string, {projectId?: string | null}>) {
        const result = [];
        for (const session of this.sessions.values()) {
            const rule = session.scheduleId ? rules.get(session.scheduleId) : undefined;
            if (this.projects.resolve(session, rule).projectId === projectId) {
                const { id, meetingName, createdAt } = session;
                result.push({ id, meetingName, createdAt });
            }
        }
        return result.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
    }
    getSession(id: string) {
        const session = this.getRecordedSession(id);
        if (session?.summaryScheduleId && !session.scheduleId)
            session.scheduleId = session.summaryScheduleId;
        return session;
    }
    getRecordedSession(id: string) {
        this.assertUnambiguous(id);
        const s = this.sessions.get(id);
        return s ? this.snapshot(s) : undefined;
    }
    recordingInUse(id: string) {
        const session = this.sessions.get(id);
        return this.active?.id === id || !!session && !terminal(session.status);
    }
    // Match the indexed directory even if another directory now has the same name.
    // A caller caching a projection may reuse it only for the same verified file stamp.
    // Destructive operations always read the full manifest.
    verifiedRecording(id: string, knownStamp?: string) {
        this.assertWritable(id);
        this.assertUnambiguous(id);
        if (!this.sessions.has(id)) throw new AppError(404, "Session not found");
        const indexed = this.recordingDirectories.get(id);
        try {
            const current = directoryIdentity(this.getSessionDirectory(id));
            if (indexed && indexed.identity === current.identity) {
                const manifest = readMatchingManifest(current.path, this.sessions.get(id)!, knownStamp);
                if (manifest) return { directory: current.path, ...manifest };
            }
        } catch { /* Missing, unsafe or replaced folder or manifest. */ }
        throw new AppError(409, "Cannot verify the recording folder or session.json. Check the recording and restart the server to rebuild the index.");
    }
    deletionDirectory(id: string) { return this.verifiedRecording(id).directory; }
    deleteSession(id: string) {
        const directory = this.deletionDirectory(id);
        if (this.recordingInUse(id))
            throw new AppError(409, "Stop the meeting and wait for recording to finish before deleting it.");
        rmSync(directory, { recursive: true, force: true });
        this.sessions.delete(id);
        this.detailVersions.delete(id);
        this.unsaved.delete(id);
        this.recordingDirectories.delete(id);
    }
    prepareMediaCleanup(id: string, fileIds: string[]) {
        const session = this.sessions.get(id);
        if (!session || !terminal(session.status)) throw new AppError(409, "Recording is still in use");
        const directory = this.deletionDirectory(id);
        this.reconcileMediaCleanup(session, directory);
        writeJsonAtomic(join(directory, 'media-cleanup.pending.json'), fileIds, { maxBytes: 2 * 1024 * 1024, durable: true });
    }
    finishMediaCleanup(id: string) {
        const session = this.sessions.get(id);
        if (session) this.reconcileMediaCleanup(session, this.deletionDirectory(id));
    }
    // Reconcile only the targeted manifest entries if cleanup was interrupted after unlink.
    private reconcileMediaCleanup(session: Session, directory: string) {
        const journal = join(directory, 'media-cleanup.pending.json');
        if (!lstatSync(journal, { throwIfNoEntry: false })) return;
        const ids: unknown = readJsonFile(journal, 2 * 1024 * 1024);
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string'))
            throw Error('Invalid media cleanup journal');
        const pending = new Set(ids);
        const files = session.files.filter(file => !pending.has(file.id) || file.status !== 'ready' ||
            basename(file.name) !== file.name || file.name.includes('\\') ||
            lstatSync(join(directory, file.name), { throwIfNoEntry: false }) !== undefined);
        if (files.length !== session.files.length) {
            this.writeSession(directory, { ...session, files }, true);
            session.files = files;
            this.detailVersions.delete(session.id);
        }
        unlinkSync(journal);
    }
    private assignmentRevision = 0;
    get membershipRevision() { return this.assignmentRevision; }
    setProject(id: string, projectId: unknown) {
        const session = this.sessions.get(id);
        if (!session) throw new AppError(404, "Session not found");
        const next = { ...session, projectId: this.projects.assignment(projectId) };
        this.save(next);
        session.projectId = next.projectId;
        this.assignmentRevision++;
        return structuredClone(session);
    }
    associateSchedule(id: string, scheduleId: string, purpose: "meeting" | "legacy-summary" = "meeting") {
        const session = this.sessions.get(id);
        if (this.recoveryPending(id) || !session || session.scheduleId || (purpose === "legacy-summary" && session.summaryScheduleId))
            return;
        if (!/^[a-zA-Z0-9-]+$/.test(scheduleId))
            throw new AppError(400, "Invalid schedule identity.");
        // Older schedules retain a last-run reference for summary prompts only.
        const field = purpose === "legacy-summary" ? "summaryScheduleId" : "scheduleId";
        this.save({ ...session, [field]: scheduleId });
        session[field] = scheduleId;
        if (field === "scheduleId") this.assignmentRevision++;
    }
    async startSession(raw: StartInput, scheduleId?: string, preset?: {
        scheduled?: boolean;
        summaryModel?: Session['summaryModel'] | null;
        issueInsightsModel?: Session['issueInsightsModel'] | null;
    }) {
        if (!this.accepting) throw new AppError(503, "The server is shutting down.");
        const input = validateInput({ ...raw, recordingMode: raw?.recordingMode ?? this.config.recordingMode });
        if (this.active)
            throw new AppError(409, "A meeting is already running. Stop it first.", "meeting_active");
        checkRecordingSpace(this.recordingsRoot, 0, false, this.recordingStorage.available, this.recordingStorage.policy);
        const zoomSettings = this.accounts();
        const zoomState = zoomSettings.connectionSession();
        const canRecover = !!zoomSettings.recoveryAccount();
        const s: Session = {
            id: randomUUID(),
            meetingName: input.meetingName!,
            ...(raw.projectId !== undefined ? { projectId: this.projects.assignment(raw.projectId) } : {}),
            summaryPrompt: input.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
            summaryPromptSource: input.summaryPrompt ? "custom" : "default",
            botName: input.botName,
            recordingMode: input.recordingMode,
            createdAt: new Date().toISOString(),
            status: "queued",
            files: [],
            attempts: [],
        };
        // A preset shares summary settings and automation. Keep its launch
        // instructions and model available if the schedule is deleted later.
        if (scheduleId) {
            if (preset && !preset.scheduled) s.summaryScheduleId = scheduleId;
            else s.scheduleId = scheduleId;
            for (const field of ['summaryModel', 'issueInsightsModel'] as const) {
                const model = preset?.[field];
                if (!model) continue;
                const snapshot = { ...model };
                if (!model.model && !model.profileVersion && this.profileVersion) {
                    try { snapshot.profileVersion = this.profileVersion(model.provider); }
                    catch { /* A missing provider must not prevent recording. */ }
                }
                s[field] = snapshot;
            }
        }
        const dir = join(this.recordingsRoot, folderPrefix(s.meetingName) + "_" + s.id);
        let created = false;
        try {
            mkdirSync(dir, { mode: 0o700 });
            created = true;
            // Legacy setgid volumes can pass that bit to a new directory.
            if (lstatSync(dir).mode & 0o2000) chmodSync(dir, 0o700);
            this.writeSession(dir, s);
        } catch (error) {
            // Only remove our newly created directory if it is still empty.
            try { if (created) rmdirSync(dir); } catch { /* Leave unexpected contents untouched. */ }
            if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? ''))
                throw new AppError(503, recordingStorageFault(error));
            throw error;
        }
        this.recordingDirectories.set(s.id, directoryIdentity(dir));
        this.sessions.set(s.id, s);
        let startAutomation: (() => void) | undefined;
        let intent: ReturnType<NonNullable<Controller['prepareAutomation']>>;
        try {
            if (scheduleId) intent = this.prepareAutomation?.(s.id, scheduleId);
        } catch {
            s.automationUnavailable = true;
        }
        this.publish('meeting.created', s.id);
        // A terminal meeting result and a terminated process are separate facts.
        const finish = (status: "completed" | "failed" | "interrupted", error?: string, attempt: "failed" | "cancelled" = "failed") => {
            if (terminal(s.status)) return;
            delete s.nextRetryAt;
            s.status = status;
            s.error = error;
            s.endedAt = new Date().toISOString();
            finishConnectingAttempts(s, attempt, error);
            if (this.saveWorkerState(s) && status === "completed") {
                startAutomation?.();
                this.publish("meeting.completed", s.id);
            }
        };
        let worker: Worker;
        try {
            worker = this.spawnWorker(dir);
        } catch (error) {
            finish("failed", "Could not start the bot worker");
            throw error;
        }

        let resolveExit!: () => void;
        const exited = new Promise<void>(resolve => { resolveExit = resolve; });
        let watchdog: NodeJS.Timeout | undefined;
        const signal = (name: NodeJS.Signals) => {
            try { worker.kill(name); }
            catch { console.warn("Could not signal meeting worker " + s.id); }
        };
        const armWatchdog = () => {
            if (watchdog) return;
            watchdog = setTimeout(() => signal("SIGKILL"), 55000);
            watchdog.unref();
        };
        const stop = () => {
            if (watchdog || terminal(s.status)) return;
            armWatchdog();
            s.status = "stopping";
            delete s.nextRetryAt;
            try { worker.send({ type: "stop" }); }
            catch { signal("SIGTERM"); }
            // A synchronous worker may already have confirmed completion.
            if (!terminal(s.status)) this.saveWorkerState(s);
        };
        const active = { id: s.id, stop, exited };
        this.active = active;
        const release = () => {
            if (this.active !== active) return;
            clearTimeout(watchdog);
            finish("interrupted", "The worker exited before confirming completion");
            this.active = undefined;
            resolveExit();
        };
        const workerError = () => {
            if (terminal(s.status)) return;
            // An IPC error can come from a live process. Failed forks also emit
            // close, even when there is no exit event.
            armWatchdog();
            finish("failed", "Bot worker error");
            signal("SIGTERM");
        };
        worker.once("exit", release);
        worker.once("close", release);
        worker.on("error", workerError);
        let recordingStarted = false;
        let startedPublished = false;
        worker.on("message", (m: any) => {
            if (terminal(s.status)) return;
            if (m?.type === 'zoom_recovery_result') {
                let saved = false;
                // Credential writes belong to this process, so revision checks and writes
                // cannot interleave with Settings disconnect or account replacement.
                try {
                    const account = zoomSettings.recoveryAccount();
                    if (s.status !== 'stopping' && account?.revision && account.revision === m.revision) {
                        if (m.zoomState)
                            saved = zoomSettings.saveRecovered(account, m.zoomState);
                        else {
                            zoomSettings.markExpired();
                            saved = true;
                        }
                    }
                }
                catch { }
                try { worker.send({ type: 'zoom_recovery_saved', saved }); }
                catch { workerError(); }
                return;
            }
            if (m?.type === "zoom_auth_expired") {
                const failedState = m.zoomState ?? zoomState;
                try {
                    if (failedState && JSON.stringify(zoomSettings.session()) === JSON.stringify(failedState))
                        zoomSettings.markExpired();
                }
                catch { }
                return;
            }
            if (m?.type === "done") {
                armWatchdog();
                s.files = Array.isArray(m.files) ? m.files : [];
                if (m.error)
                    finish("failed", typeof m.error === "string" ? redact(m.error) : "Bot worker error");
                else if (!recordingStarted)
                    finish("interrupted", "The meeting stopped before recording started.", "cancelled");
                else
                    finish("completed");
                return;
            }
            if (!applyProgress(s, m)) return;
            if (s.status === "recording" && !recordingStarted) {
                recordingStarted = true;
                try { startAutomation = intent?.persist(); }
                catch { s.automationUnavailable = true; }
            }
            if (this.saveWorkerState(s) && s.status === "recording" && !startedPublished) {
                startedPublished = true;
                this.publish("meeting.started", s.id);
            }
        });
        try {
            worker.send({ type: "start", input, sessionId: s.id, sessionDir: dir, spacePolicy: this.recordingStorage.policy, zoomState, ...(canRecover ? { zoomRoot: this.root } : {}) });
        } catch (error) {
            workerError();
            throw error;
        }
        return this.snapshot(s);
    }
    requestStop(id: string) {
        if (!this.sessions.has(id))
            throw new AppError(404, "Session not found");
        const active = this.active;
        if (active?.id !== id) return {};
        active.stop();
        return { exited: active.exited, warning: this.unsaved.has(id) ? storageWarning : undefined };
    }
    async stopSession(id: string) {
        await this.requestStop(id).exited;
    }
    stopAccepting() { this.accepting = false; }
    async shutdown() {
        if (this.active)
            await this.stopSession(this.active.id);
    }
}
