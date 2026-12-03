import { validateAutomation } from '../../core/automation/workflow';
import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';
export async function schedulesRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, options, automation } = context;
    if (path === "/api/schedules/automation-steps" && req.method === "GET") {
        json(200, { steps: automation.catalog() });
        return true;
    }
    const input = async (id?: string) => {
        const value = await body();
        if (value && Object.hasOwn(value, 'automation')) {
            const previous = id ? options.scheduler?.list().find(rule => rule.id === id)?.automation : undefined;
            value.automation = validateAutomation(value.automation, automation.catalog(), previous);
        }
        return value;
    };
    if (path === "/api/schedules" && options.scheduler) {
        if (req.method === "GET")
            json(200, { schedules: options.scheduler.list() });
        else if (req.method === "POST")
            json(201, options.scheduler.create(await input()));
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    const schedule = path.match(/^\/api\/schedules\/([a-zA-Z0-9-]+)$/);
    if (schedule && options.scheduler) {
        if (req.method === "PUT")
            json(200, options.scheduler.update(schedule[1], await input(schedule[1])));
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
