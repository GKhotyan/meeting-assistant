import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';

function positiveInteger(value: string | null, fallback: number) {
    if (value === null) return fallback;
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1)
        throw new AppError(400, 'Invalid pagination');
    return number;
}

export async function projectsRoutes({ path, req, res, url, body, json, controller, overviews, options, plugins }: RouteContext): Promise<boolean> {
    const projects = controller.projects;
    if (path === '/api/projects') {
        if (req.method === 'GET') json(200, { projects: projects.list() });
        else if (req.method === 'POST') json(201, projects.create((await body())?.name));
        else throw new AppError(405, 'Method not allowed');
        return true;
    }
    const plugin = /^\/api\/projects\/([a-zA-Z0-9-]+)\/plugins\/([a-z][a-z0-9-]*)\/([a-z][a-z0-9-]*)$/.exec(path);
    if (plugin) {
        const [, projectId, pluginId, endpoint] = plugin;
        projects.get(projectId);
        const metadata = plugins.routeMetadata(pluginId, endpoint);
        if (metadata.scope !== 'project')
            throw new AppError(404, 'Plugin endpoint not found');
        const method = req.method;
        if (method !== 'GET' && method !== 'POST' && method !== 'PUT')
            throw new AppError(405, 'Method not allowed');
        const readInput = async () => {
            const query = Object.fromEntries(url.searchParams);
            const keys = Object.keys(query);
            if (keys.length !== url.searchParams.size || keys.some(key => method !== 'GET' || !metadata.queryKeys?.includes(key)))
                throw new AppError(400, 'Unexpected or repeated query parameter');
            if (method === 'GET') return keys.length ? query : undefined;
            const input = await body();
            if (!input || typeof input !== 'object' || Array.isArray(input))
                throw new AppError(400, 'Expected a JSON object');
            if (Object.hasOwn(input, 'projectId'))
                throw new AppError(400, 'Use only the project ID in the path');
            projects.get(projectId);
            return input;
        };
        const abort = new AbortController();
        const disconnect = () => { if (!res.writableFinished) abort.abort(); };
        res.once('close', disconnect);
        if (res.destroyed) disconnect();
        try {
            const result = await plugins.routeProject(pluginId, endpoint, projectId, method, readInput, abort.signal);
            if (!abort.signal.aborted) json(200, result);
        } catch (error) {
            if (!abort.signal.aborted) throw error;
        } finally {
            res.off('close', disconnect);
        }
        return true;
    }
    const jira = /^\/api\/projects\/([a-zA-Z0-9-]+)\/jira(\/statuses)?$/.exec(path);
    if (jira) {
        const [, projectId, statuses] = jira;
        projects.get(projectId);
        const method = req.method;
        if (statuses ? method !== 'POST' : method !== 'GET' && method !== 'PUT')
            throw new AppError(405, 'Method not allowed');
        json(200, await plugins.route('jira', statuses ? 'project-statuses' : 'project-link', '', method, async () => {
            if (method === 'GET') return { projectId };
            const input = await body();
            if (statuses) {
                const revision = input?.revision;
                if (typeof revision !== 'string' || !/^[0-9a-f-]{36}$/.test(revision) || Object.keys(input).length !== 1)
                    throw new AppError(400, 'Reopen the Jira tab and try again.');
                return { projectId, revision };
            }
            const key = typeof input?.key === 'string' ? input.key.trim() : '';
            if (!/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(key) || Object.keys(input).length !== 1)
                throw new AppError(400, 'Enter a Jira project key, such as PIM.');
            return { projectId, key: key.toUpperCase() };
        }));
        return true;
    }
    const saved = /^\/api\/projects\/([a-zA-Z0-9-]+)\/overview\/history(?:\/([a-zA-Z0-9-]+))?$/.exec(path);
    if (saved) {
        projects.get(saved[1]);
        if (req.method === 'GET') {
            if (saved[2]) json(200,overviews.getHistory(saved[1],saved[2]));
            else json(200,overviews.listHistory(saved[1],positiveInteger(url.searchParams.get('page'),1),Math.min(100,positiveInteger(url.searchParams.get('limit'),10))));
        } else if (req.method === 'DELETE' && saved[2]) {
            overviews.deleteHistory(saved[1],saved[2]);
            json(200,{status:'deleted'});
        } else throw new AppError(405,'Method not allowed');
        return true;
    }
    const detail = /^\/api\/projects\/([a-zA-Z0-9-]+)(\/overview)?$/.exec(path);
    if (!detail) return false;
    const id = detail[1];
    if (!detail[2] && req.method === 'PUT') {
        json(200, projects.rename(id, (await body())?.name));
        return true;
    }
    if (req.method !== 'GET' && !(detail[2] && req.method === 'POST'))
        throw new AppError(405, 'Method not allowed');
    const range = req.method === 'POST' ? await body() : undefined;
    const project = projects.get(id);
    const rules = new Map(options.scheduler?.list().map(rule => [rule.id, rule]));
    const history = controller.projectHistory(id, rules);
    if (detail[2] && req.method === 'GET') {
        json(200, overviews.form(id, history, { start: url.searchParams.get('start'), end: url.searchParams.get('end') }));
    } else if (detail[2]) {
        const abort = new AbortController();
        const disconnect = () => { if (!res.writableFinished) abort.abort(); };
        res.once('close', disconnect);
        if (res.destroyed) disconnect();
        try {
            const result = await overviews.generate(id, history, range, abort.signal);
            if (!abort.signal.aborted) json(200, result);
        } catch (error) {
            if (!abort.signal.aborted) throw error;
        } finally {
            res.off('close', disconnect);
        }
    } else {
        const limit = Math.min(100, positiveInteger(url.searchParams.get('limit'), 20));
        const requestedPage = positiveInteger(url.searchParams.get('page'), 1);
        const page = Math.min(requestedPage, Math.max(1, Math.ceil(history.length / limit)));
        const sessions = history.slice((page - 1) * limit, page * limit);
        json(200, { project, sessions, page, total: history.length });
    }
    return true;
}
