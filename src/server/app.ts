import { ConfigurationLoadError } from '../core/configuration-load';
import { parsePublicOrigin } from './access';
import { storageRoutes } from './routes/storage';
import { projectsRoutes } from './routes/projects';
import {transcriptionRoutes} from './routes/transcription';
import {summaryRoutes} from './routes/summary';
import { recordingsRoutes } from './routes/recordings';
import { sessionsRoutes } from './routes/sessions';
import { providerSettingsRoutes } from './routes/provider-settings';
import { schedulesRoutes } from './routes/schedules';
import { settingsRoutes } from './routes/settings';
import { composeServices } from './composition';
import { pluginRoutes } from './routes/plugins';
import type { ZoomConnection } from '../providers/meeting/zoom/connection';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,timingSafeEqual} from 'node:crypto';
import type {Controller} from '../core/meetings/controller';
import {AppError} from '../core/meetings/types';
import type {Scheduler} from '../core/scheduling/schedules';
const hash = (s: string) => createHash("sha256").update(s).digest();
export function createApp(
  controller: Controller,
  options: { zoom?: ZoomConnection; password?: string; publicDir: string; scheduler?: Scheduler; publicOrigin?: string; deepgramFetch?: typeof fetch; whisperOrigin?: string; gigaamOrigin?: string; aiFetch?: typeof fetch; jiraFetch?: typeof fetch; services?:ReturnType<typeof composeServices> },
) {
  const services = options.services ?? composeServices(controller, {...options,schedules:()=>options.scheduler?.list()??[]});
  const {ai,deepgram,localSTT,transcriptions,summaries,overviews,plugins,zoom} = services;

  const checkAdmission = () => {
    if (services.stopping.aborted) throw new AppError(503, 'The server is shutting down.');
  };
  const publicUrl = parsePublicOrigin(options.publicOrigin);
  const server=createServer(async (req, res) => {
    try {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self'; frame-ancestors 'none'",
      );
      const url = new URL(req.url || "/", "http://localhost");
      const path = url.pathname;
      const json = (status: number, data: unknown) => {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(data));
      };
      checkAdmission();
      if (path === "/health" && req.method === "GET") {
        json(200, { status: "ok" });
        return;
      }
      if (options.password) {
        const auth = req.headers.authorization || "";
        let valid = false;
        try {
          if (auth.startsWith("Basic ")) {
            const value = Buffer.from(auth.slice(6), "base64").toString();
            valid = timingSafeEqual(
              hash(value),
              hash("assistant:" + options.password),
            );
          }
        } catch {}
        if (!valid) {
          res.setHeader(
            "WWW-Authenticate",
            'Basic realm="Meeting Assistant", charset="UTF-8"',
          );
          json(401, { error: "Authentication required" });
          return;
        }
      }
      if (["POST", "PUT", "DELETE"].includes(req.method || "")) {
        if (req.headers.origin) {
          let allowed = false;
          try {
            const origin = new URL(req.headers.origin);
            allowed = publicUrl
              ? origin.origin === publicUrl.origin
              : origin.host === req.headers.host;
          } catch {}
          if (!allowed) throw new AppError(403, "Cross-site requests are not allowed");
        }
        if (!(req.headers["content-type"] || "").startsWith("application/json"))
          throw new AppError(415, "Content-Type must be application/json");
      }
      const body = async () => {
        // Each of the 8,000 UTF-16 units can take six bytes in escaped JSON.
        const overview = req.method === "POST" && /^\/api\/projects\/[a-zA-Z0-9-]+\/overview$/.test(path);
        const schedule = path === "/api/schedules" || /^\/api\/schedules\/[a-zA-Z0-9-]+$/.test(path);
        const limit = overview || schedule ? 65536 : 16384;
        let bytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > limit) throw new AppError(413, "Request body is too large");
          chunks.push(chunk);
        }
        checkAdmission();
        try {
          return JSON.parse(Buffer.concat(chunks).toString() || "{}");
        } catch {
          throw new AppError(400, "Invalid JSON");
        }
      };
      await services.ready;
      checkAdmission();
      if (controller.readOnly) {
        const readOnly = controller.readOnly;
        if (req.method !== 'GET') throw new AppError(503, readOnly);
        if (path === '/api/schedules') return json(200, { schedules: [], readOnly });
        if (path === '/api/plugins') return json(200, { plugins: [], readOnly });
        // Only archive reads reach the regular handlers. In particular no plugin
        // callbacks, credential metadata, cleanup previews or provider discovery.
        if (path.startsWith('/api/') &&
            !/^\/api\/sessions(?:\/[a-zA-Z0-9-]+(?:\/(?:transcription|summary(?:\/download)?|storage|files\/[a-zA-Z0-9-]+))?)?$/.test(path))
          throw new AppError(503, readOnly);
      }
      if (await pluginRoutes({path,method:req.method??'',url,body,json,plugins,automation:services.automation})) return;
      if (path === '/api/providers' && req.method === 'GET') {json(200,{stt:services.stt.list(),llm:services.llm.list()});return;}
      const context={imageProvider:services.imageProvider,sessionCards:services.sessionCards,path,req,res,url,publicUrl,body,json,controller,zoom,options,ai,llm:services.llm,compatibleModels:services.compatibleModels,llmUsage:services.llmUsage,deepgram,localSTT,transcriptions,summaries,overviews,plugins,automation:services.automation,cleanup:services.cleanup,measureStorage:services.measureStorage,storageSettings:services.storageSettings,deleteMeeting:services.deleteMeeting};
      if (await storageRoutes(context)) return;
      if (await settingsRoutes(context)) return;
      if (await projectsRoutes(context)) return;
      if (await schedulesRoutes(context)) return;
      if (await providerSettingsRoutes(context)) return;
      if (await transcriptionRoutes(context)) return;
      if (await summaryRoutes(context)) return;
      if (await sessionsRoutes(context)) return;
      if (await recordingsRoutes(context)) return;
      const assets: Record<string, string> = {
        "/": "index.html",
        "/projects.js": "projects.js",
        "/project-overview.js": "project-overview.js",
        "/app.js": "app.js",
        "/schedule-summary.js": "schedule-summary.js",
        "/schedule-automation.js": "schedule-automation.js",
        "/ai-settings.js": "ai-settings.js",
        "/compatible-model-settings.js": "compatible-model-settings.js",
        "/llm-statistic.js": "llm-statistic.js",
        "/local-stt-settings.js": "local-stt-settings.js",
        "/whisper-settings.js": "local-stt-settings.js",
        "/storage-settings.js": "storage-settings.js",
        "/zoom-settings.js": "zoom-settings.js",
        "/meeting.js": "meeting.js",
        "/meeting-summary.js": "meeting-summary.js",
        "/style.css": "style.css",
        "/core/plugins.js": "core/plugins.js",
        "/plugins/transcript-statistics.js": "plugins/transcript-statistics.js",
        "/plugins/screen-ocr.js": "plugins/screen-ocr.js",
        "/plugins/issue-insights.js": "plugins/issue-insights.js",
        "/plugins/ai-screen-analysis.js": "plugins/ai-screen-analysis.js",
        "/plugins/jira-analytics.js": "plugins/jira-analytics.js",
        "/plugins/jira.js": "plugins/jira.js",
        "/plugins/outgoing-webhooks.js": "plugins/outgoing-webhooks.js",
        "/screen-ocr-setup.html": "screen-ocr-setup.html",
      };
      if (req.method === "GET" && assets[path]) {
        const file = assets[path];
        const mime = file.endsWith(".html")
          ? "text/html; charset=utf-8"
          : file.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : "text/css; charset=utf-8";
        res.writeHead(200, { "Content-Type": mime });
        res.end(readFileSync(join(options.publicDir, file)));
        return;
      }
      throw new AppError(404, "Not found");
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = e instanceof AppError ? e.status : 500;
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          error:
            status === 500 && !(e instanceof ConfigurationLoadError)
              ? "Internal error. Check the server logs."
              : (e as Error).message,
        }),
      );
      if (status === 500)
        console.error(e instanceof ConfigurationLoadError ? e.message : "HTTP request failed.");
    }
  });
  server.on('close', () => {
    if (!services.stopping.aborted) void services.close().catch(() => console.error('Service shutdown failed'));
  });
  return server;
}
