import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';

function positiveInteger(value: string | null, fallback: number) {
    if (value === null) return fallback;
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1)
        throw new AppError(400, 'Invalid pagination');
    return number;
}

export async function projectsRoutes({ path, req, url, body, json, controller, options }: RouteContext): Promise<boolean> {
    const projects = controller.projects;
    if (path === '/api/projects') {
        if (req.method === 'GET') json(200, { projects: projects.list() });
        else if (req.method === 'POST') json(201, projects.create((await body())?.name));
        else throw new AppError(405, 'Method not allowed');
        return true;
    }
    const detail = /^\/api\/projects\/([a-zA-Z0-9-]+)$/.exec(path);
    if (!detail) return false;
    const id = detail[1];
    if (req.method === 'PUT') json(200, projects.rename(id, (await body())?.name));
    else if (req.method === 'GET') {
        const project = projects.get(id);
        const limit = Math.min(100, positiveInteger(url.searchParams.get('limit'), 20));
        const requestedPage = positiveInteger(url.searchParams.get('page'), 1);
        const rules = new Map(options.scheduler?.list().map(rule => [rule.id, rule]));
        const history = controller.projectHistory(id, rules);
        const page = Math.min(requestedPage, Math.max(1, Math.ceil(history.length / limit)));
        const sessions = history.slice((page - 1) * limit, page * limit);
        json(200, { project, sessions, page, total: history.length });
    } else throw new AppError(405, 'Method not allowed');
    return true;
}
