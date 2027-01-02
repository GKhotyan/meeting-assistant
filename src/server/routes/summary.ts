import { AppError } from '../../core/meetings/types';
import { parseModel } from '../../core/llm-selection';
import type { RouteContext } from './context';
export async function summaryRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, res, body, json, summaries } = context;
    const summary = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/summary(\/download|\/preview)?$/);
    if (summary) {
        if (summary[2] === '/preview') {
            if (req.method !== 'POST') throw new AppError(405, 'Method not allowed');
            const selection = parseModel(await body());
            if (!selection) throw new AppError(400, 'Choose a model.');
            json(200, await summaries.form(summary[1], selection));
        }
        else if (summary[2]) {
            if (req.method !== "GET")
                throw new AppError(405, "Method not allowed");
            const result = summaries.get(summary[1]).result;
            if (!result)
                throw new AppError(404, "No saved summary yet.");
            res.writeHead(200, {
                "Content-Type": "text/markdown; charset=utf-8",
                "Content-Disposition": `attachment; filename="${summary[1]}-summary.md"`,
            });
            res.end(result.text);
        }
        else if (req.method === "GET")
            json(200, context.controller.readOnly ? summaries.get(summary[1]) : await summaries.form(summary[1]));
        else if (req.method === "POST") {
            const input = await body();
            const checkAdmission = () => {
                if (context.automation.isRunning(summary[1]))
                    throw new AppError(409, "Wait for automation to finish before generating a summary.");
            };
            checkAdmission();
            json(202, await summaries.start(summary[1], input, checkAdmission));
        }
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    return false;
}
