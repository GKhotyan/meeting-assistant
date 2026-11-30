import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';
export async function sessionsRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, controller, transcriptions, summaries } = context;
    if (path === "/api/sessions") {
        if (req.method === "GET")
            json(200, { sessions: controller.list().map(session => ({ ...session, transcription: transcriptions.summary(session.id), summary: summaries.status(session.id) })) });
        else if (req.method === "POST")
            json(201, await controller.startSession(await body()));
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    const stop = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/stop$/);
    if (stop && req.method === "POST") {
        await body();
        const id = stop[1];
        if (!controller.getSession(id))
            throw new AppError(404, "Session not found");
        void controller.stopSession(id).catch(() => { });
        json(202, { status: "stopping" });
        return true;
    }
    const detail = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)$/);
    if (detail && req.method === "DELETE") {
        if (transcriptions.isRunning(detail[1]))
            throw new AppError(409, "Wait for transcription to finish before deleting this meeting.");
        if (summaries.isRunning(detail[1]))
            throw new AppError(409, "Wait for summary generation to finish before deleting this meeting.");
        controller.deleteSession(detail[1]);
        json(200, { status: "deleted" });
        return true;
    }
    if (detail && req.method === "GET") {
        const session = controller.getSession(detail[1]);
        if (!session)
            throw new AppError(404, "Session not found");
        json(200, session);
        return true;
    }
    return false;
}
