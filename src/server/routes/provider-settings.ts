import { AppError } from '../../core/meetings/types';
import { aiProvider, checkAI } from '../../infrastructure/settings/ai';
import { checkDeepgram, cleanKey } from '../../infrastructure/settings/deepgram';
import { localSTTAddress } from '../../infrastructure/settings/local-stt';
import type { RouteContext } from './context';
export async function providerSettingsRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, controller, options, ai, deepgram, localSTT } = context;
    const route = /^\/api\/settings\/(whisper|gigaam)(\/check)?$/.exec(path);
    if (route) {
        const { provider, settings } = route[1] === 'whisper' ? localSTT.whisper : localSTT.gigaam;
        if (route[2]) {
            if (req.method !== 'POST') return false;
            const value = await body();
            if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'address'))
                throw new AppError(400, route[1] === 'whisper'
                    ? 'Enter a Whisper server URL to check or use the configured address.'
                    : 'Enter a GigaAM-v3 server URL to check or use the configured address.');
            json(200, await provider.check(Object.hasOwn(value, 'address') ? localSTTAddress(value.address) : undefined));
        } else if (req.method === 'GET') json(200, settings.metadata());
        else if (req.method === 'PUT') json(200, settings.save((await body())?.address));
        else if (req.method === 'DELETE') {
            await body();
            json(200, settings.reset());
        } else throw new AppError(405, 'Method not allowed');
        return true;
    }
    if (path === "/api/settings/ai/check" && req.method === "POST") {
        const value = await body();
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw new AppError(400, "Invalid AI settings.");
        const provider = aiProvider(value.provider);
        if (value.apiKey !== undefined && value.apiKey !== "")
            cleanKey(value.apiKey);
        const key = value.apiKey || ai.key(provider);
        if (!key)
            throw new AppError(400, "Enter or save an API key for this provider first.");
        json(200, await checkAI(provider, key, options.aiFetch));
        return true;
    }
    if (path === "/api/settings/ai/provider") {
        if (req.method !== "PUT")
            throw new AppError(405, "Method not allowed");
        json(200, ai.select(aiProvider((await body())?.provider)));
        return true;
    }
    if (path === "/api/settings/ai") {
        if (req.method === "GET")
            json(200, ai.metadata());
        else if (req.method === "PUT")
            json(200, ai.save(await body()));
        else if (req.method === "DELETE")
            json(200, ai.remove(aiProvider((await body())?.provider)));
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    if (path === "/api/settings/deepgram/check" && req.method === "POST") {
        const value = await body();
        if (!value || typeof value !== "object" || Array.isArray(value) ||
            (value.apiKey !== undefined && (typeof value.apiKey !== "string" || value.apiKey.length > 512 || /[^\x20-\x7e]/.test(value.apiKey))))
            throw new AppError(400, "Enter a valid API key.");
        const key = value.apiKey?.trim() ? value.apiKey : deepgram.key();
        if (!key)
            throw new AppError(400, "Enter or save a Deepgram API key first.");
        json(200, await checkDeepgram(key, options.deepgramFetch));
        return true;
    }
    if (path === "/api/settings/deepgram") {
        if (req.method === "GET")
            json(200, deepgram.metadata());
        else if (req.method === "PUT")
            json(200, deepgram.save((await body())?.apiKey));
        else if (req.method === "DELETE")
            json(200, deepgram.remove());
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    if (path === "/api/settings") {
        if (req.method === "GET")
            json(200, controller.settings());
        else if (req.method === "PUT")
            json(200, controller.setSettings(await body()));
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    return false;
}
