import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';
export async function schedulesRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, options } = context;
    if (path === "/api/schedules" && options.scheduler) {
        if (req.method === "GET")
            json(200, { schedules: options.scheduler.list() });
        else if (req.method === "POST")
            json(201, options.scheduler.create(await body()));
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    const schedule = path.match(/^\/api\/schedules\/([a-zA-Z0-9-]+)$/);
    if (schedule && options.scheduler) {
        if (req.method === "PUT")
            json(200, options.scheduler.update(schedule[1], await body()));
        else if (req.method === "DELETE") {
            options.scheduler.delete(schedule[1]);
            json(200, { status: "deleted" });
        }
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    return false;
}
