import { createHash } from 'node:crypto';
import type { Session } from '../../core/meetings/types';
import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';
export async function sessionsRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, controller, transcriptions, summaries, automation } = context;
    const assignment = (session: Session) => controller.projects.resolve(session, context.options.scheduler?.projectRule(session.scheduleId));
    function present(session: Session) {
        const { summaryScheduleId, ...recorded } = session;
        return { ...recorded, scheduleId: recorded.scheduleId ?? summaryScheduleId, ...assignment(session) };
    }
    if (path === "/api/sessions") {
        if (req.method === "GET") {
            const conflicts = controller.recordingConflicts();
            if (context.url.searchParams.get('view') === 'cards') {
                const sessions = await context.sessionCards.list();
                const data = JSON.stringify({ sessions, ...(conflicts.length ? { conflicts } : {}) });
                const tag = '"' + createHash('sha256').update(data).digest('base64url') + '"';
                context.res.setHeader('ETag', tag);
                if (req.headers['if-none-match'] === tag) {
                    context.res.writeHead(304).end();
                } else {
                    context.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(data);
                }
                return true;
            }
            const sessions = controller.list().map(session => ({ ...present(session),
                transcription: transcriptions.summary(session.id), summary: summaries.status(session.id) }));
            json(200, { sessions, ...(conflicts.length ? { conflicts } : {}) });
        }
        else if (req.method === "POST") {
            const session = await controller.startSession(await body());
            json(201, present(session));
        }
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    const project = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/project$/.exec(path);
    if (project && req.method === 'PUT') {
        const input = await body();
        const session = controller.getRecordedSession(project[1]);
        if (!session) throw new AppError(404, 'Session not found');
        if (assignment(session).projectFromSchedule)
            throw new AppError(409, 'Edit the schedule to change this project');
        if (!input || !Object.hasOwn(input, 'projectId'))
            throw new AppError(400, 'Choose a project or No project');
        const updated = controller.setProject(session.id, input.projectId);
        json(200, present(updated));
        return true;
    }
    const stop = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/stop$/);
    if (stop && req.method === "POST") {
        await body();
        const { warning } = controller.requestStop(stop[1]);
        json(202, { status: "stopping", warning });
        return true;
    }
    const detail = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)$/);
    if (detail && req.method === "DELETE") {
        await context.deleteMeeting(detail[1]);
        json(200, { status: "deleted" });
        return true;
    }
    if (detail && req.method === "GET") {
        const session = controller.getRecordedSession(detail[1]);
        if (!session)
            throw new AppError(404, "Session not found");
        const pluginTabs = context.plugins.meetingTabs(session.id);
        const automationRun = session.scheduleId ? automation.status(session.id) : undefined;
        const scheduled = !automationRun && session.scheduleId
            ? context.options.scheduler?.list().find(rule => rule.id === session.scheduleId)?.automation : undefined;
        const automationStepIds = automationRun?.plannedSteps ?? (automationRun
            ? [...automationRun.completed, ...(automationRun.currentStep ? [automationRun.currentStep] : [])]
            : scheduled?.enabled ? scheduled.steps.map(step => step.id) : []);
        json(200, { ...present(session), ...(pluginTabs ? { pluginTabs } : {}),
            ...(automationRun ? { automation: automationRun } : {}), ...(automationStepIds.length ? { automationStepIds } : {}) });
        return true;
    }
    return false;
}
