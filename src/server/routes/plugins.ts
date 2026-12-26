import type { Automation } from '../../core/automation/workflow';
import type { PluginManager } from '../../plugin-manager/manager';
import { AppError } from '../../core/meetings/types';
export async function pluginRoutes({ path, method, url, body, json, plugins, automation }: {
    path: string;
    method: string;
    url: URL;
    body: () => Promise<any>;
    json: (status: number, data: unknown) => void;
    plugins: PluginManager;
    automation: Pick<Automation, 'isRunning'>;
}): Promise<boolean> {
    if (path === '/api/plugins') {
        if (method !== 'GET')
            throw new AppError(405, 'Method not allowed');
        json(200, { plugins: plugins.catalog() });
        return true;
    }
    const match = /^\/api\/plugins\/([a-z][a-z0-9-]*)(?:\/([a-z][a-z0-9-]*))?$/.exec(path);
    if (!match)
        return false;
    const [, id, endpoint] = match;
    if (id === 'jira' && (endpoint === 'project-link' || endpoint === 'project-statuses'))
        throw new AppError(404, 'Plugin endpoint not found');
    plugins.get(id);
    if (!endpoint) {
        if (method !== 'GET')
            throw new AppError(405, 'Method not allowed');
        json(200, plugins.get(id));
    }
    else if (endpoint === 'enabled') {
        if (method !== 'PUT')
            throw new AppError(405, 'Method not allowed');
        const input = await body();
        if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.enabled !== 'boolean' || Object.keys(input).some(k => k !== 'enabled'))
            throw new AppError(400, 'enabled must be a boolean');
        json(200, await plugins.setEnabled(id, input.enabled));
    }
    else {
        const { scope, acceptsPostInput } = plugins.routeMetadata(id, endpoint);
        if (scope === 'project')
            throw new AppError(404, 'Plugin endpoint not found');
        if (method !== 'GET' && method !== 'POST' && !(scope === 'settings' && method === 'PUT'))
            throw new AppError(405, 'Method not allowed');
        const ids = url.searchParams.getAll('meetingId');
        if (scope === 'meeting' && ids.length !== 1)
            throw new AppError(400, 'A meetingId is required');
        if (scope === 'settings' && ids.length)
            throw new AppError(400, 'A meetingId is not allowed');
        const readInput = method === 'GET' ? undefined : async () => {
            const input = await body();
            const expectsEmpty = method === 'POST' && !acceptsPostInput;
            if (!input || typeof input !== 'object' || Array.isArray(input) ||
                (expectsEmpty && Object.keys(input).length))
                throw new AppError(400, expectsEmpty ? 'Expected an empty JSON object' : 'Expected a JSON object');
            if (scope === 'meeting' && automation.isRunning(ids[0]))
                throw new AppError(409, 'Wait for automation to finish before running this action.');
            return input;
        };
        json(200, await plugins.route(id, endpoint, ids[0] ?? '', method, readInput));
    }
    return true;
}
