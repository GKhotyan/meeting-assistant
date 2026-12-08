import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';

export async function storageRoutes({ path, req, json, body, cleanup, storageSettings }: RouteContext) {
    const base = '/api/settings/storage';
    if (path === base) {
        if (req.method === 'GET') json(200, storageSettings.get());
        else if (req.method === 'PUT') json(200, storageSettings.save(await body()));
        else throw new AppError(405, 'Method not allowed');
        return true;
    }
    if (path === base + '/preview' || path === base + '/cleanup') {
        if (req.method !== 'POST') throw new AppError(405, 'Method not allowed');
        const input = await body();
        json(200, path === base + '/preview'
            ? await cleanup.preview(input)
            : await cleanup.execute(input?.token));
        return true;
    }
    return false;
}
