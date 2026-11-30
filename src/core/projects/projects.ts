import { randomUUID } from 'node:crypto';
import { closeSync, constants, openSync, readFileSync } from 'node:fs';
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
    private state: ProjectState = { projects: [], deletedScheduleProjects: {} };

    constructor(root: string) {
        this.file = join(root, 'projects.json');
        let fd: number;
        try { fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        try {
            const state = JSON.parse(readFileSync(fd, 'utf8'));
            if (!Array.isArray(state?.projects) || !state.projects.every((p: Project) =>
                typeof p?.id === 'string' && typeof p.name === 'string') ||
                !state.deletedScheduleProjects || typeof state.deletedScheduleProjects !== 'object' ||
                Array.isArray(state.deletedScheduleProjects) ||
                !Object.values(state.deletedScheduleProjects).every(id => typeof id === 'string'))
                throw new Error('Invalid project storage');
            this.state = state;
        } finally { closeSync(fd); }
    }

    private save(next: ProjectState) {
        writeJsonAtomic(this.file, next);
        this.state = next;
    }

    list() { return structuredClone(this.state.projects); }

    get(id: string) {
        const project = this.state.projects.find(p => p.id === id);
        if (!project) throw new AppError(404, 'Project not found');
        return { ...project };
    }

    assignment(id: unknown): string | null {
        if (id === null) return null;
        if (typeof id !== 'string' || !this.state.projects.some(project => project.id === id))
            throw new AppError(400, 'Choose an existing project');
        return id;
    }

    create(name: unknown) {
        const project = { id: randomUUID(), name: projectName(name) };
        this.save({ ...this.state, projects: [...this.state.projects, project] });
        return { ...project };
    }

    rename(id: string, name: unknown) {
        const project = { ...this.get(id), name: projectName(name) };
        this.save({ ...this.state, projects: this.state.projects.map(p => p.id === id ? project : p) });
        return { ...project };
    }

    // Save before removing the rule. A surviving live rule always takes precedence
    // if saving the schedule fails or the process exits between the two writes.
    rememberDeletedSchedule(id: string, projectId: string | null) {
        const archived = { ...this.state.deletedScheduleProjects };
        if ((archived[id] ?? null) === projectId) return;
        if (projectId === null) delete archived[id];
        else archived[id] = projectId;
        this.save({ ...this.state, deletedScheduleProjects: archived });
    }

    resolve(session: Session, schedule?: { projectId?: string | null }) {
        if (schedule) return { projectId: schedule.projectId ?? null, projectFromSchedule: true };
        const archived = session.scheduleId && Object.hasOwn(this.state.deletedScheduleProjects, session.scheduleId)
            ? this.state.deletedScheduleProjects[session.scheduleId] : null;
        return { projectId: session.projectId === undefined ? archived : session.projectId, projectFromSchedule: false };
    }
}
