import { PublishedWriteError, writeJsonAtomic } from '../write-json';
import { readOptionalJsonFile } from '../read-file';
import { loadConfiguration, restoreAndRestart } from '../configuration-load';
import { Projects } from '../projects/projects';
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseAutomation, type AutomationConfig } from '../automation/workflow';
import { summaryPrompt } from "../summary/prompt";
import { parseModel } from "../llm-selection";
import { validateInput } from "../meetings/controller";
import type { Controller } from "../meetings/controller";
import { AppError, type RecordingMode, type ModelSelection } from "../meetings/types";

const maxBytes = 32 * 1024 * 1024;
export interface ScheduleInput {
    projectId?: string | null;
    botName?: string;
    summaryPrompt?: string;
    summaryModel?: ModelSelection | null;
    issueInsightsModel?: ModelSelection | null;
    automation?: AutomationConfig;
    jiraAdditional?: null | ({ enabled: true; scopeVersion: string; summary: boolean; insights: boolean } &
        ({ mode: 'jql'; jql: string } | { mode: 'statuses'; statusIds: string[] }));
    name: string;
    meetingUrl: string;
    weekdays: number[]; // ISO weekdays: Monday=1, Sunday=7
    time: string;
    timeZone: string;
    recordingMode: RecordingMode;
    enabled?: boolean;
}
export interface Schedule extends ScheduleInput {
    revision?: string;
    botName: string;
    summaryPrompt: string;
    id: string;
    enabled: boolean;
    nextRunAt?: string;
    lastRun?: {
        scheduledAt: string;
        status: "starting" | "started" | "skipped" | "failed";
        sessionId?: string;
        reason?: string;
    };
}
function formatter(timeZone: string) {
    return new Intl.DateTimeFormat("en-GB", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
}
function localMillis(format: Intl.DateTimeFormat, date: number) {
    const parts = Object.fromEntries(format.formatToParts(date).map(p => [p.type, p.value]));
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
}
export function nextOccurrence(rule: Pick<ScheduleInput, "weekdays" | "time" | "timeZone">, after: Date): string {
    const format = formatter(rule.timeZone);
    const local = new Date(localMillis(format, after.getTime()));
    const [hour, minute] = rule.time.split(":").map(Number);
    for (let day = 0; day <= 14; day++) {
        const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day, hour, minute);
        if (!rule.weekdays.includes(new Date(wall).getUTCDay() || 7))
            continue;
        // Sample offsets on both sides of a clock change; verify each candidate's wall time.
        const candidates = new Set<number>();
        for (const delta of [-36, 0, 36]) {
            const sample = wall + delta * 3600000;
            const offset = localMillis(format, sample) - sample;
            const candidate = wall - offset;
            if (localMillis(format, candidate) === wall)
                candidates.add(candidate);
        }
        // The first occurrence wins on a repeated DST hour, including after it has passed.
        const first = [...candidates].sort((a, b) => a - b)[0];
        if (first !== undefined && first > after.getTime())
            return new Date(first).toISOString();
    }
    throw Error("Could not calculate the next weekly occurrence");
}
// Keep only the bounded schedule DTO. The plugin validates the actual destination and query.
function additional(value: ScheduleInput['jiraAdditional']) {
    if (value === null) return null;
    if (value?.enabled === true && typeof value.scopeVersion === 'string' && /^[a-f0-9]{64}$/.test(value.scopeVersion) &&
        typeof value.summary === 'boolean' && typeof value.insights === 'boolean' && (value.summary || value.insights)) {
        const { enabled, summary, insights, scopeVersion, mode } = value;
        const base = { enabled, summary, insights, scopeVersion } as const;
        if (mode === 'jql' && typeof value.jql === 'string' && value.jql.trim() && value.jql.length <= 2000)
            return { ...base, mode, jql: value.jql } as const;
        if (mode === 'statuses' && Array.isArray(value.statusIds) && value.statusIds.length && value.statusIds.length <= 100 &&
            value.statusIds.every(id => typeof id === 'string' && /^\d{1,32}$/.test(id)))
            return { ...base, mode, statusIds: value.statusIds.slice() };
    }
    throw new AppError(400, 'Choose a Jira filter and at least one consumer.');
}

function validate(value: ScheduleInput): ScheduleInput & {
    enabled: boolean;
    botName: string;
    summaryPrompt: string;
} {
    if (typeof value?.name !== "string" || !value.name.trim() || value.name.trim().length > 100)
        throw new AppError(400, "Meeting name must contain 1 to 100 characters");
    if (!Array.isArray(value.weekdays) || !value.weekdays.length || value.weekdays.length > 7 ||
        value.weekdays.some(d => !Number.isInteger(d) || d < 1 || d > 7))
        throw new AppError(400, "Choose one or more weekdays");
    if (typeof value.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time))
        throw new AppError(400, "Choose a time in HH:mm format");
    const timeZone = value.timeZone ?? "Europe/Moscow";
    try {
        if (typeof timeZone !== "string" || !timeZone.trim())
            throw Error();
        formatter(timeZone);
    }
    catch {
        throw new AppError(400, "Choose a valid IANA time zone, such as Europe/Moscow");
    }
    if (value.enabled !== undefined && typeof value.enabled !== "boolean")
        throw new AppError(400, "Enabled must be true or false");
    const input = validateInput({ meetingUrl: value.meetingUrl, recordingMode: value.recordingMode, botName: value.botName === undefined ? "Engineering Assistant" : value.botName });
    return {
        summaryPrompt: summaryPrompt(value.summaryPrompt),
        ...(value.summaryModel === undefined ? {} : { summaryModel: parseModel(value.summaryModel) }),
        ...(value.issueInsightsModel === undefined ? {} : { issueInsightsModel: parseModel(value.issueInsightsModel) }),
        ...(value.jiraAdditional === undefined ? {} : { jiraAdditional: additional(value.jiraAdditional) }),
        ...(value.automation === undefined ? {} : { automation: parseAutomation(value.automation) }),
        name: value.name.trim(), meetingUrl: input.meetingUrl, botName: input.botName,
        weekdays: [...new Set(value.weekdays)].sort((a, b) => a - b),
        time: value.time, timeZone, recordingMode: input.recordingMode!, enabled: value.enabled ?? true,
    };
}

function storedSchedules(value: unknown): Schedule[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw Error();
    const ids = new Set<string>();
    return value.map((rule: Schedule) => {
        if (typeof rule?.id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(rule.id) || ids.has(rule.id) ||
            typeof rule.meetingUrl !== 'string' || (rule.timeZone !== undefined && typeof rule.timeZone !== 'string') ||
            (rule.projectId != null && typeof rule.projectId !== 'string') ||
            (rule.revision !== undefined && typeof rule.revision !== 'string') ||
            (rule.nextRunAt !== undefined && typeof rule.nextRunAt !== 'string'))
            throw Error();
        const { id, projectId, revision, nextRunAt, lastRun } = rule;
        if (lastRun !== undefined && (!lastRun || !['starting', 'started', 'skipped', 'failed'].includes(lastRun.status) ||
            typeof lastRun.scheduledAt !== 'string' || !Number.isFinite(Date.parse(lastRun.scheduledAt)) ||
            (lastRun.sessionId !== undefined && typeof lastRun.sessionId !== 'string') ||
            (lastRun.reason !== undefined && typeof lastRun.reason !== 'string')))
            throw Error();
        ids.add(id);
        const run = lastRun && { status: lastRun.status, scheduledAt: lastRun.scheduledAt,
            sessionId: lastRun.sessionId, reason: lastRun.reason };
        return { id, projectId, revision, nextRunAt, lastRun: run, ...validate(rule) };
    });
}

export function readSchedules(root: string) {
    return loadConfiguration({ file: 'schedules.json', subsystem: 'Scheduler', recovery: restoreAndRestart },
        () => readOptionalJsonFile(join(root, 'schedules.json'), maxBytes), storedSchedules);
}

export class Scheduler {
    private projects: Projects;
    private rules: Schedule[];
    private stopped = false;
    private timer?: ReturnType<typeof setInterval>;
    private running?: Promise<void>;
    private file: string;
    constructor(root: string, private controller: {
        projects?: Projects;
        settings(): {
            botName: string;
        };
        startSession(input: Parameters<Controller["startSession"]>[0], scheduleId?: string, models?: Parameters<Controller["startSession"]>[2]): Promise<{
            id: string;
        }>;
        associateSchedule?(sessionId: string, scheduleId: string, purpose: "legacy-summary"): void;
    }, private now: () => Date = () => new Date(), rules = readSchedules(root)) {
        mkdirSync(root, { recursive: true });
        this.projects = controller.projects ?? new Projects(root);
        this.file = join(root, "schedules.json");
        // Legacy rules need a version for preset selection before their next save.
        this.rules = rules.map(rule => rule.revision ? rule : { ...rule, revision: randomUUID() });
        for (const rule of this.rules) {
            if (rule.lastRun?.status === "started" && rule.lastRun.sessionId)
                this.controller.associateSchedule?.(rule.lastRun.sessionId, rule.id, "legacy-summary");
            if (rule.lastRun?.status === "starting") {
                rule.lastRun.status = "failed";
                rule.lastRun.reason = "Service restarted during launch; automatic retry was skipped.";
            }
        }
    }
    private save(durable = false) {
        writeJsonAtomic(this.file, this.rules, { maxBytes, durable });
    }
    projectRule(id?: string) {
        const rule = id && this.rules.find(r => r.id === id);
        return rule ? { projectId: rule.projectId } : undefined;
    }
    list(): Schedule[] { return structuredClone(this.rules); }
    create(input: ScheduleInput): Schedule {
        const value = validate(input);
        const rule: Schedule = { ...value, id: randomUUID(), revision: randomUUID(),
            ...(input.projectId !== undefined ? { projectId: this.projects.assignment(input.projectId) } : {}),
            nextRunAt: value.enabled ? nextOccurrence(value, this.now()) : undefined };
        this.rules.push(rule);
        try {
            this.save();
        }
        catch (e) {
            this.rules.pop();
            throw e;
        }
        return structuredClone(rule);
    }
    update(id: string, input: Partial<ScheduleInput> & {
        expectedSummaryPrompt?: string;
    }): Schedule {
        const index = this.rules.findIndex(r => r.id === id);
        if (index < 0)
            throw new AppError(404, "Schedule not found");
        if (!input || typeof input !== "object" || Array.isArray(input))
            throw new AppError(400, "Invalid schedule");
        const old = this.rules[index];
        if (input.expectedSummaryPrompt !== undefined) {
            if (typeof input.expectedSummaryPrompt !== "string")
                throw new AppError(400, "Invalid expected summary prompt.");
            if (input.expectedSummaryPrompt !== old.summaryPrompt)
                throw new AppError(409, "The shared prompt changed elsewhere. Cancel and reopen the editor before saving.");
        }
        const value = validate({ ...old, ...input });
        const changed = !old.enabled || old.time !== value.time || old.timeZone !== value.timeZone ||
            JSON.stringify(old.weekdays) !== JSON.stringify(value.weekdays);
        const rule: Schedule = { ...old, ...value, revision: randomUUID(),
            ...(input.projectId !== undefined && input.projectId !== old.projectId
                ? { projectId: this.projects.assignment(input.projectId) } : {}),
            nextRunAt: !value.enabled ? undefined : changed ? nextOccurrence(value, this.now()) : old.nextRunAt };
        this.rules[index] = rule;
        try {
            this.save();
        }
        catch (e) {
            this.rules[index] = old;
            throw e;
        }
        return structuredClone(rule);
    }
    delete(id: string) {
        const index = this.rules.findIndex(r => r.id === id);
        if (index < 0)
            throw new AppError(404, "Schedule not found");
        this.projects.rememberDeletedSchedule(id, this.rules[index].projectId ?? null);
        const [removed] = this.rules.splice(index, 1);
        try {
            this.save();
        }
        catch (e) {
            this.rules.splice(index, 0, removed);
            throw e;
        }
    }
    tick(): Promise<void> {
        if (this.running)
            return this.running;
        this.running = this.runDue().finally(() => { this.running = undefined; });
        return this.running;
    }
    private async runDue() {
        for (const rule of [...this.rules]) {
            if (this.stopped) return;
            if (!this.rules.includes(rule) || !rule.enabled || !rule.nextRunAt)
                continue;
            const now = this.now();
            const scheduled = Date.parse(rule.nextRunAt);
            if (typeof rule.nextRunAt !== "string" || !Number.isFinite(scheduled)) {
                console.warn("Skipping schedule with invalid nextRunAt");
                continue;
            }
            if (scheduled > now.getTime())
                continue;
            const missed = now.getTime() - scheduled >= 60000;
            const previousRun = rule.lastRun;
            const previousNext = rule.nextRunAt;
            rule.lastRun = { scheduledAt: rule.nextRunAt, status: missed ? "skipped" : "starting",
                ...(missed ? { reason: "Missed scheduled time while the service was unavailable." } : {}) };
            rule.nextRunAt = nextOccurrence(rule, now);
            // Persist the claim before spawning a worker. Never retry an uncertain launch on restart.
            try {
                this.save(!missed);
            }
            catch (e) {
                if (e instanceof PublishedWriteError) throw e;
                rule.lastRun = previousRun;
                rule.nextRunAt = previousNext;
                throw e;
            }
            if (missed)
                continue;
            try {
                const session = await this.controller.startSession({ meetingUrl: rule.meetingUrl,
                    meetingName: rule.name, botName: rule.botName, recordingMode: rule.recordingMode, summaryPrompt: rule.summaryPrompt }, rule.id,
                    { scheduled: true, summaryModel: rule.summaryModel, issueInsightsModel: rule.issueInsightsModel });
                rule.lastRun.status = "started";
                rule.lastRun.sessionId = session.id;
            }
            catch (e) {
                const busy = e instanceof AppError && e.conflictCode === "meeting_active";
                rule.lastRun.status = busy ? "skipped" : "failed";
                rule.lastRun.reason = busy ? "Skipped because another meeting is still active." : "Could not start the meeting. Check Zoom sign-in, saved credentials and recording history.";
            }
            if (this.rules.includes(rule))
                this.save();
        }
    }
    start() {
        if (this.timer)
            return;
        this.stopped = false;
        const poll = () => { void this.tick().catch(() => console.error("Scheduler could not persist or process scheduled meetings")); };
        this.timer = setInterval(poll, 10000);
        this.timer.unref();
        poll();
    }
    async stop() {
        this.stopped = true;
        clearInterval(this.timer);
        this.timer = undefined;
        await this.running;
    }
}
