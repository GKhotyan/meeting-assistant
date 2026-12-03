import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, type Session } from '../meetings/types';
import { writeJsonAtomic } from '../write-json';

interface Project { id: string; name: string }
interface ProjectState {
    projects: Project[];
    deletedScheduleProjects: Record<string, string>;
}

function projectName(name: unknown): string {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100)
        throw new AppError(400, 'Project name must contain 1 to 100 characters');
    return name.trim();
}

export class Projects {
    private readonly file: string;
    private state: ProjectState | undefined;

    constructor(root: string) {
        this.file = join(root, 'projects.json');
        try { this.state = this.readState(); }
        catch { /* Leave the catalog unavailable and preserve the file for recovery. */ }
    }

    private readState(): ProjectState {
        let fd: number;
        try { fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { projects: [], deletedScheduleProjects: {} };
            throw error;
        }
        try {
            if (!fstatSync(fd).isFile()) throw new Error('Invalid project storage');
            const state = JSON.parse(readFileSync(fd, 'utf8'));
            if (!Array.isArray(state?.projects) || !state.projects.every((p: Project) =>
                typeof p?.id === 'string' && typeof p.name === 'string') ||
                !state.deletedScheduleProjects || typeof state.deletedScheduleProjects !== 'object' ||
                Array.isArray(state.deletedScheduleProjects) ||
                !Object.values(state.deletedScheduleProjects).every(id => typeof id === 'string'))
                throw new Error('Invalid project storage');
            return state;
        } finally { closeSync(fd); }
    }

    private availableState(): ProjectState {
        if (!this.state)
            throw new AppError(409, 'Project catalog unavailable. Restore projects.json from backup and restart the application.');
        return this.state;
    }

    private save(next: ProjectState) {
        writeJsonAtomic(this.file, next);
        this.state = next;
    }

    list() { return structuredClone(this.availableState().projects); }

    get(id: string) {
        const project = this.availableState().projects.find(p => p.id === id);
        if (!project) throw new AppError(404, 'Project not found');
        return { ...project };
    }

    assignment(id: unknown): string | null {
        const state = this.availableState();
        if (id === null) return null;
        if (typeof id !== 'string' || !state.projects.some(project => project.id === id))
            throw new AppError(400, 'Choose an existing project');
        return id;
    }

    create(name: unknown) {
        const state = this.availableState();
        const project = { id: randomUUID(), name: projectName(name) };
        this.save({ ...state, projects: [...state.projects, project] });
        return { ...project };
    }

    rename(id: string, name: unknown) {
        const state = this.availableState();
        const project = { ...this.get(id), name: projectName(name) };
        this.save({ ...state, projects: state.projects.map(p => p.id === id ? project : p) });
        return { ...project };
    }

    // Save before removing the rule. A surviving live rule always takes precedence
    // if saving the schedule fails or the process exits between the two writes.
    rememberDeletedSchedule(id: string, projectId: string | null) {
        if (projectId === null && !this.state) return;
        const state = this.availableState();
        const archived = { ...state.deletedScheduleProjects };
        if ((archived[id] ?? null) === projectId) return;
        if (projectId === null) delete archived[id];
        else archived[id] = projectId;
        try {
            this.save({ ...state, deletedScheduleProjects: archived });
        } catch {
            throw new AppError(409, "Cannot save the schedule's project assignment. Check that the application can write projects.json and retry.");
        }
    }

    resolve(session: Session, schedule?: { projectId?: string | null }) {
        if (schedule) return { projectId: schedule.projectId ?? null, projectFromSchedule: true };
        if (session.projectId !== undefined) return { projectId: session.projectId, projectFromSchedule: false };
        if (session.scheduleId && !this.state) return { projectFromSchedule: false };
        const archived = this.state?.deletedScheduleProjects;
        const projectId = session.scheduleId && archived && Object.hasOwn(archived, session.scheduleId)
            ? archived[session.scheduleId] : null;
        return { projectId, projectFromSchedule: false };
    }
}
