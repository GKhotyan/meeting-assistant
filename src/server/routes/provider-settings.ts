import { AppError } from '../../core/meetings/types';
import { aiProvider, checkAI } from '../../infrastructure/settings/ai';
import { checkDeepgram, cleanKey } from '../../infrastructure/settings/deepgram';
import type { RouteContext } from './context';
export async function providerSettingsRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, controller, options, ai, deepgram } = context;
    if (path === "/api/settings/whisper/check" && req.method === "POST") {
        const value = await body();
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length)
            throw new AppError(400, 'The connection check takes no parameters.');
        json(200, await context.whisper.check());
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
