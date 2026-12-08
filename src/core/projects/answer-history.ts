import { randomUUID } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../meetings/types';

export interface ProjectAnswerSnapshot {
    question: string;
    answer: string;
    createdAt: string;
    start: string;
    end: string;
    included: number;
    total: number;
    meetingIds: string[];
    meetings: { id: string; meetingName: string }[];
    unreadableSummaries?: ProjectAnswerSnapshot['meetings'];
}
export interface SavedProjectAnswer extends ProjectAnswerSnapshot { version: 1; id: string; projectId: string }
const recordId = /^\d{16}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxBytes = 4 * 1024 * 1024;
const missing = () => new AppError(404, 'Saved answer not found in this project.');
const unreadable = () => new AppError(409, 'Cannot read saved answer history. Check the project files.');
const validMeeting = (meeting: ProjectAnswerSnapshot['meetings'][number]) =>
    typeof meeting?.id === 'string' && /^[a-zA-Z0-9-]+$/.test(meeting.id) && typeof meeting.meetingName === 'string';

function valid(entry: SavedProjectAnswer): boolean {
    return !!entry && entry.version === 1 && typeof entry.id === 'string' && recordId.test(entry.id) &&
        typeof entry.projectId === 'string' && typeof entry.question === 'string' && !!entry.question.trim() && entry.question.length <= 8000 &&
        typeof entry.answer === 'string' && !!entry.answer.trim() &&
        [entry.createdAt,entry.start,entry.end].every(v => typeof v === 'string' && Number.isFinite(Date.parse(v))) &&
        Date.parse(entry.end) > Date.parse(entry.start) &&
        Number.isSafeInteger(entry.included) && entry.included > 0 && Number.isSafeInteger(entry.total) && entry.total >= entry.included &&
        Array.isArray(entry.meetings) && entry.meetings.length === entry.included && entry.meetings.every(validMeeting) &&
        (entry.unreadableSummaries === undefined || (Array.isArray(entry.unreadableSummaries) &&
            entry.unreadableSummaries.length <= entry.total - entry.included && entry.unreadableSummaries.every(validMeeting))) &&
        Array.isArray(entry.meetingIds) && entry.meetingIds.every(id => typeof id === 'string' && entry.meetings.some(m => m.id === id));
}

/** One local writer, trusted data root, immutable snapshots and guarded descendant paths. */
export class ProjectAnswerHistory {
    private sequence = 0;
    constructor(private root: string) {}

    private directory(projectId: string, create = false): string | undefined {
        if (!/^[a-zA-Z0-9-]{1,100}$/.test(projectId)) throw missing();
        let path = this.root;
        for (const segment of ['project-answer-history', projectId]) {
            path = join(path,segment);
            try {
                if (create) mkdirSync(path,{recursive:true,mode:0o700});
                const stat=lstatSync(path);
                if (!stat.isDirectory() || stat.isSymbolicLink()) throw unreadable();
            } catch (error) {
                if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
                throw unreadable();
            }
        }
        return path;
    }

    save(projectId: string, snapshot: ProjectAnswerSnapshot): SavedProjectAnswer {
        const directory=this.directory(projectId,true)!;
        const newest=readdirSync(directory).filter(name=>name.endsWith('.json')&&recordId.test(name.slice(0,-5))).sort().at(-1);
        this.sequence = Math.max(Date.now(),this.sequence+1,newest?Number(newest.slice(0,16))+1:0);
        const id=String(this.sequence).padStart(16,'0')+'-'+randomUUID();
        const entry: SavedProjectAnswer={...structuredClone(snapshot),version:1,id,projectId};
        if (!valid(entry)) throw new AppError(409,'Cannot save an invalid project answer.');
        const text=JSON.stringify(entry);
        if (Buffer.byteLength(text)>maxBytes) throw new AppError(413,'The answer is too large to save in history.');
        const file=join(directory,id+'.json'), temporary=file+'.'+randomUUID()+'.tmp';
        try {
            writeFileSync(temporary,text,{flag:'wx',mode:0o600});
            renameSync(temporary,file);
        } finally {
            try { unlinkSync(temporary); } catch { /* Renamed or never created. */ }
        }
        return entry;
    }

    get(projectId: string, id: string): SavedProjectAnswer {
        if (!recordId.test(id)) throw missing();
        const directory=this.directory(projectId);
        if (!directory) throw missing();
        let fd: number | undefined;
        try {
            fd=openSync(join(directory,id+'.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
            const stat=fstatSync(fd);
            if (!stat.isFile() || stat.size>maxBytes) throw unreadable();
            const entry=JSON.parse(readFileSync(fd,'utf8'));
            if (!valid(entry) || entry.id!==id || entry.projectId!==projectId) throw unreadable();
            return entry;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing();
            throw unreadable();
        } finally { if (fd!==undefined) closeSync(fd); }
    }

    list(projectId: string, requestedPage: number, limit: number) {
        if (!Number.isSafeInteger(requestedPage)||requestedPage<1||!Number.isSafeInteger(limit)||limit<1||limit>100)
            throw new AppError(400,'Invalid pagination');
        const directory=this.directory(projectId);
        let files: string[]=[];
        try { if (directory) files=readdirSync(directory).filter(name=>name.endsWith('.json')&&recordId.test(name.slice(0,-5))).sort().reverse(); }
        catch { throw unreadable(); }
        const total=files.length, page=Math.min(requestedPage,Math.max(1,Math.ceil(total/limit)));
        const entries=files.slice((page-1)*limit,page*limit).map(name=> {
            const {id,projectId:project,question,createdAt,start,end}=this.get(projectId,name.slice(0,-5));
            return {id,projectId:project,question,createdAt,start,end};
        });
        return {entries,page,total};
    }

    delete(projectId: string, id: string) {
        this.get(projectId,id);
        try { unlinkSync(join(this.directory(projectId)!,id+'.json')); }
        catch { throw new AppError(409,'Could not delete the saved answer. Try again.'); }
    }
}
