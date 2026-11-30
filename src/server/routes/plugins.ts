import type { PluginManager } from '../../plugin-manager/manager';
import { AppError } from '../../core/meetings/types';
export async function pluginRoutes({ path, method, url, body, json, plugins }: {
    path: string;
    method: string;
    url: URL;
    body: () => Promise<any>;
    json: (status: number, data: unknown) => void;
    plugins: PluginManager;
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
        if (method !== 'GET')
            throw new AppError(405, 'Method not allowed');
        const ids = url.searchParams.getAll('meetingId');
        if (ids.length !== 1)
            throw new AppError(400, 'A meetingId is required');
        json(200, await plugins.route(id, endpoint, ids[0]));
    }
    return true;
}
