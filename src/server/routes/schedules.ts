import { validateAutomation } from '../../core/automation/workflow';
import { AppError } from '../../core/meetings/types';
import { parseSummaryModel } from '../../core/summary/instructions';
import type { RouteContext } from './context';
export async function schedulesRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, url, options, automation, llm } = context;
    if (path === "/api/schedules/automation-steps" && req.method === "GET") {
        json(200, { steps: automation.catalog() });
        return true;
    }
    const isBuiltIn = (provider: string) => provider === 'openai' || provider === 'zai';
    const efforts = (provider: string, model: string) => llm.get(provider).describe(model, 'default').reasoningEfforts;
    if (path === '/api/schedules/summary-model-efforts' && req.method === 'GET') {
        const selection = parseSummaryModel({ provider: url.searchParams.get('provider'), model: url.searchParams.get('model') });
        if (!selection?.model || !isBuiltIn(selection.provider)) throw new AppError(400, 'Choose an OpenAI or z.ai model.');
        json(200, { efforts: efforts(selection.provider, selection.model) });
        return true;
    }
    const input = async (id?: string) => {
        const value = await body();
        if (value && Object.hasOwn(value, 'summaryModel')) {
            const selection = parseSummaryModel(value.summaryModel);
            if (selection) {
                if (isBuiltIn(selection.provider)) {
                    if (!selection.model) throw new AppError(400, 'Enter a summary model ID.');
                    if (!efforts(selection.provider, selection.model).includes(selection.effort ?? 'default'))
                        throw new AppError(400, 'This model does not support the selected reasoning effort.');
                } else {
                    if (!Object.hasOwn(context.ai.metadata().providers, selection.provider))
                        throw new AppError(400, 'Choose a saved summary provider.');
                    if (selection.model) throw new AppError(400, 'Choose the saved model profile to use for summaries.');
                    if (selection.effort && selection.effort !== 'default')
                        throw new AppError(400, 'This model profile uses the default reasoning effort.');
                }
            }
            value.summaryModel = selection;
        }
        if (value && Object.hasOwn(value, 'automation')) {
            const previous = id ? options.scheduler?.list().find(rule => rule.id === id)?.automation : undefined;
            value.automation = validateAutomation(value.automation, automation.catalog(), previous);
        }
        if (value && Object.hasOwn(value, 'jiraAdditional') && value.jiraAdditional !== null) {
            const previous = id && options.scheduler?.list().find(rule => rule.id === id);
            const project = Object.hasOwn(value, 'projectId') ? value.projectId : previous && previous.projectId;
            if (!project || typeof project !== 'string') throw new AppError(400, 'Choose a project linked to Jira.');
            value.jiraAdditional = await context.plugins.routeProject('jira', 'additional-options', project, 'POST',
                async () => ({ action: 'validate', config: value.jiraAdditional }));
        }
        return value;
    };
    if (path === "/api/schedules" && options.scheduler) {
        if (req.method === "GET")
            json(200, { schedules: options.scheduler.list() });
        else if (req.method === "POST")
            json(201, options.scheduler.create(await input()));
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    const schedule = path.match(/^\/api\/schedules\/([a-zA-Z0-9-]+)$/);
    if (schedule && options.scheduler) {
        if (req.method === "PUT")
            json(200, options.scheduler.update(schedule[1], await input(schedule[1])));
        else if (req.method === "DELETE") {
            options.scheduler.delete(schedule[1]);
            json(200, { status: "deleted" });
        }
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    return false;
}
