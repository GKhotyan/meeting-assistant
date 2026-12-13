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
import { constants, openSync, closeSync, fstatSync, lstatSync, realpathSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, } from "node:fs";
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
const storageWarning = "Could not save the latest meeting status. Check available disk space and recording folder permissions.";

function applyProgress(s: Session, m: any): boolean {
    if (m?.type === "name_warning" && typeof m.detail === "string") {
        s.nameWarning = redact(m.detail);
        return true;
    }
    if (m?.type === "attempts") {
        const attempts = attemptSnapshot(m.attempts);
        if (!attempts)
            return false;
        s.attempts = attempts;
        delete s.nextRetryAt;
        if (s.status !== "stopping") {
            delete s.error;
            if (typeof m.nextRetryAt === "string" && Number.isFinite(Date.parse(m.nextRetryAt))) {
                s.nextRetryAt = m.nextRetryAt;
                s.status = "retrying";
            }
            else if (["connecting", "connected"].includes(attempts.at(-1)!.outcome)) {
                s.status = "joining";
            }
        }
    }
    else if (m?.type === "status" &&
        ["joining", "waiting", "recording", "stopping"].includes(m.status)) {
        if (s.status !== "stopping")
            s.status = m.status as Status;
        if (typeof m.detail === "string")
            s.error = redact(m.detail);
        if (m.status === "recording") {
            delete s.error;
            delete s.nextRetryAt;
        }
    }
    else return false;
    return true;
}

function directoryIdentity(path: string) {
    const stat = lstatSync(path, { bigint: true });
    return { path, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':') };
}

export class Controller {
    private publish(type: PluginEventType, id: string) { try {
        void this.events.dispatch({ type, meetingId: id, occurredAt: new Date().toISOString() }).catch(() => { });
    }
    catch { } }
    private readonly recordingsRoot: string;
    private sessions = new Map<string, Session>();
    private recordingDirectories = new Map<string, ReturnType<typeof directoryIdentity>>();
    private duplicateIds = new Map<string, number>();
    private detailVersions = new Map<string, string>();
    private unsaved = new Set<string>();
    private active?: { id: string; stop: () => void; exited: Promise<void> };
    private config = { botName: "Engineering Assistant", recordingMode: "video" as RecordingMode };
    constructor(readonly root: string, private spawnWorker: (dir: string) => Worker, private accounts: () => MeetingAccountStore = () => guest, readonly events = new DomainEvents(), readonly projects = new Projects(root)) {
        mkdirSync(join(root, "recordings"), { recursive: true });
        this.recordingsRoot = realpathSync(join(root, "recordings"));
        if (existsSync(join(root, "settings.json")))
            this.config = JSON.parse(readFileSync(join(root, "settings.json"), "utf8"));
        this.config.recordingMode = recordingMode(this.config.recordingMode);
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
                const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
                let s: Session;
                try {
                    const contents = readFileSync(fd, "utf8");
                    problem = "invalid JSON in session.json";
                    s = JSON.parse(contents);
                } finally {
                    closeSync(fd);
                }
                problem = "invalid fields in session.json";
                if (!s || typeof s.id !== "string" || !/^[a-zA-Z0-9-]+$/.test(s.id))
                    throw new Error();
                // Even a damaged manifest can claim an otherwise valid meeting ID.
                const count = (counts.get(s.id) ?? 0) + 1;
                counts.set(s.id, count);
                if (count > 1) this.duplicateIds.set(s.id, count);
                if (typeof s.createdAt !== "string" || !Array.isArray(s.files) ||
                    !s.files.every(f => f && typeof f.name === "string" && typeof f.id === "string") ||
                    !(terminal(s.status) || ["queued", "joining", "waiting", "retrying", "recording", "stopping"].includes(s.status)))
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
                    s.interruptionDetectedAt = new Date().toISOString();
                    s.error = "The worker exited before recording finished";
                    writeJsonAtomic(join(this.checkedDirectory(directory), "session.json"), s);
                }
                try {
                    this.reconcileMediaCleanup(s, directory);
                } catch {
                    console.warn('Could not reconcile media cleanup for meeting ' + s.id);
                }
                this.recordingDirectories.set(s.id, directoryIdentity(directory));
                this.sessions.set(s.id, s);
            } catch {
                console.warn(`Skipped recording ${s.id}: cannot persist session.json recovery`);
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
    private save(s: Session) {
        this.detailVersions.delete(s.id);
        writeJsonAtomic(join(this.getSessionDirectory(s.id), "session.json"), s);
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
    settings() {
        return { ...this.config };
    }
    setSettings(value: {
        botName: string;
        recordingMode?: RecordingMode;
    }) {
        const botName = validateInput({
            meetingUrl: "https://zoom.us/j/12345678901",
            botName: value?.botName,
        }).botName;
        this.config = { botName, recordingMode: recordingMode(value.recordingMode ?? this.config.recordingMode) };
        writeJsonAtomic(join(this.root, "settings.json"), this.config);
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
    deletionDirectory(id: string) {
        this.assertUnambiguous(id);
        if (!this.sessions.has(id)) throw new AppError(404, "Session not found");
        const indexed = this.recordingDirectories.get(id);
        try {
            const current = directoryIdentity(this.getSessionDirectory(id));
            if (!indexed) this.recordingDirectories.set(id, current);
            if (!indexed || indexed.identity === current.identity) return current.path;
        } catch { /* Missing, unsafe or replaced folder. */ }
        throw new AppError(409, "The recording folder changed or is inaccessible. Check the recording before deleting.");
    }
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
        const directory = this.getSessionDirectory(id);
        this.reconcileMediaCleanup(session, directory);
        writeJsonAtomic(join(directory, 'media-cleanup.pending.json'), fileIds);
    }
    finishMediaCleanup(id: string) {
        const session = this.sessions.get(id);
        if (session) this.reconcileMediaCleanup(session, this.getSessionDirectory(id));
    }
    // Reconcile only the targeted manifest entries if cleanup was interrupted after unlink.
    private reconcileMediaCleanup(session: Session, directory: string) {
        const journal = join(directory, 'media-cleanup.pending.json');
        if (!lstatSync(journal, { throwIfNoEntry: false })) return;
        const fd = openSync(journal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let ids: unknown;
        try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.size > 2 * 1024 * 1024) throw Error('Invalid media cleanup journal');
            ids = JSON.parse(readFileSync(fd, 'utf8'));
        } finally {
            closeSync(fd);
        }
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string'))
            throw Error('Invalid media cleanup journal');
        const pending = new Set(ids);
        const files = session.files.filter(file => !pending.has(file.id) || file.status !== 'ready' ||
            basename(file.name) !== file.name || file.name.includes('\\') ||
            lstatSync(join(directory, file.name), { throwIfNoEntry: false }) !== undefined);
        if (files.length !== session.files.length) {
            writeJsonAtomic(join(directory, 'session.json'), { ...session, files });
            session.files = files;
            this.detailVersions.delete(session.id);
        }
        unlinkSync(journal);
    }
    setProject(id: string, projectId: unknown) {
        const session = this.sessions.get(id);
        if (!session) throw new AppError(404, "Session not found");
        const next = { ...session, projectId: this.projects.assignment(projectId) };
        this.save(next);
        session.projectId = next.projectId;
        return structuredClone(session);
    }
    associateSchedule(id: string, scheduleId: string, purpose: "meeting" | "legacy-summary" = "meeting") {
        const session = this.sessions.get(id);
        if (!session || session.scheduleId || (purpose === "legacy-summary" && session.summaryScheduleId))
            return;
        if (!/^[a-zA-Z0-9-]+$/.test(scheduleId))
            throw new AppError(400, "Invalid schedule identity.");
        // Older schedules retain a last-run reference for summary prompts only.
        const field = purpose === "legacy-summary" ? "summaryScheduleId" : "scheduleId";
        this.save({ ...session, [field]: scheduleId });
        session[field] = scheduleId;
    }
    async startSession(raw: StartInput, scheduleId?: string) {
        const input = validateInput({ ...raw, recordingMode: raw?.recordingMode ?? this.config.recordingMode });
        if (this.active)
            throw new AppError(409, "A meeting is already running. Stop it first.", "meeting_active");
        const zoomSettings = this.accounts();
        const zoomState = zoomSettings.connectionSession();
        const canRecover = !!zoomSettings.recoveryAccount();
        const s: Session = {
            id: randomUUID(),
            meetingName: input.meetingName!,
            ...(raw.projectId !== undefined ? { projectId: this.projects.assignment(raw.projectId) } : {}),
            ...(scheduleId ? { scheduleId } : {}),
            summaryPrompt: input.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
            summaryPromptSource: input.summaryPrompt ? "custom" : "default",
            botName: input.botName,
            recordingMode: input.recordingMode,
            createdAt: new Date().toISOString(),
            status: "queued",
            files: [],
            attempts: [],
        };
        const dir = join(this.recordingsRoot, folderPrefix(s.meetingName) + "_" + s.id);
        mkdirSync(dir);
        try {
            writeJsonAtomic(join(this.checkedDirectory(dir), "session.json"), s);
        } catch (error) {
            // Only remove our newly created directory if it is still empty.
            try { rmdirSync(dir); } catch { /* Leave unexpected contents untouched. */ }
            throw error;
        }
        this.recordingDirectories.set(s.id, directoryIdentity(dir));
        this.sessions.set(s.id, s);
        this.publish('meeting.created', s.id);
        // A terminal meeting result and a terminated process are separate facts.
        const finish = (status: "completed" | "failed" | "interrupted", error?: string, attempt: "failed" | "cancelled" = "failed") => {
            if (terminal(s.status)) return;
            delete s.nextRetryAt;
            s.status = status;
            s.error = error;
            s.endedAt = new Date().toISOString();
            finishConnectingAttempts(s, attempt, error);
            if (this.saveWorkerState(s) && status === "completed")
                this.publish("meeting.completed", s.id);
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
            if (s.status === "recording") recordingStarted = true;
            if (this.saveWorkerState(s) && s.status === "recording" && !startedPublished) {
                startedPublished = true;
                this.publish("meeting.started", s.id);
            }
        });
        try {
            worker.send({ type: "start", input, sessionId: s.id, sessionDir: dir, zoomState, ...(canRecover ? { zoomRoot: this.root } : {}) });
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
    async shutdown() {
        if (this.active)
            await this.stopSession(this.active.id);
    }
}
