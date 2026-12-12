import { AppError } from '../../core/meetings/types';
import { DEFAULT_SUMMARY_PROMPT, SUMMARY_PROMPT_LIMIT } from '../../core/summary/prompt';
import type { RouteContext } from './context';
export async function settingsRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, res, publicUrl, body, json, zoom } = context;
    if (path === '/api/settings/llm-statistic') {
        if (req.method !== 'GET') throw new AppError(405, 'Method not allowed');
        json(200, context.llmUsage.snapshot());
        return true;
    }
    if (path === "/api/summary-instructions" && req.method === "GET") {
        json(200, { defaultPrompt: DEFAULT_SUMMARY_PROMPT, maxLength: SUMMARY_PROMPT_LIMIT });
        return true;
    }
    if (path.startsWith("/api/settings/zoom")) {
        if (req.headers["sec-fetch-site"] === "cross-site" || req.headers["sec-fetch-site"] === "same-site")
            throw new AppError(403, "Cross-site browser access is not allowed");
        if (req.headers.origin) {
            const origin = new URL(req.headers.origin);
            if (publicUrl ? origin.origin !== publicUrl.origin : origin.host !== req.headers.host)
                throw new AppError(403, "Cross-site browser access is not allowed");
        }
        if (path === "/api/settings/zoom") {
            if (req.method === "GET")
                json(200, zoom.metadata());
            else if (req.method === "DELETE") {
                await body();
                await zoom.disconnect();
                json(200, zoom.metadata());
            }
            else
                throw new AppError(405, "Method not allowed");
        }
        else if (path === "/api/settings/zoom/connect" && req.method === "POST")
            json(202, zoom.connect(await body()));
        else if (path === "/api/settings/zoom/check" && req.method === "POST") {
            await body();
            json(202, zoom.check());
        }
        else if (path === "/api/settings/zoom/cancel" && req.method === "POST") {
            await body();
            await zoom.cancel();
            json(200, zoom.metadata());
        }
        else if (path === "/api/settings/zoom/browser/frame" && req.method === "GET") {
            const frame = await zoom.frame();
            res.writeHead(200, { "Content-Type": "image/jpeg", "Cross-Origin-Resource-Policy": "same-origin" });
            res.end(frame);
        }
        else if (path === "/api/settings/zoom/browser/input" && req.method === "POST") {
            await zoom.input(await body());
            json(200, { ok: true });
        }
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    return false;
}
