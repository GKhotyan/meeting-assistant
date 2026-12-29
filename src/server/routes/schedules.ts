import { validateAutomation } from '../../core/automation/workflow';
import { AppError } from '../../core/meetings/types';
import { parseModel, profileVersion } from '../../core/llm-selection';
import type { RouteContext } from './context';
export async function schedulesRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, url, options, automation, llm } = context;
    if (path === "/api/schedules/automation-steps" && req.method === "GET") {
        json(200, { steps: automation.catalog() });
        return true;
    }
    if (path === '/api/schedules/ai-options' && req.method === 'GET') {
        const { provider, providers } = context.ai.metadata();
        const options = Object.entries(providers).map(([id, prefs]) => {
            const model = llm.get(id);
            return { id, ...prefs, name: model.name, profileVersion: profileVersion(model),
                endpoint: model.destination?.endpoint };
        });
        json(200, { provider, options });
        return true;
    }
    if (path === '/api/schedules/summary-model-efforts' && req.method === 'GET') {
        const selection = parseModel({ provider: url.searchParams.get('provider'), model: url.searchParams.get('model') });
        if (!selection?.model || !Object.hasOwn(context.ai.metadata().providers, selection.provider))
            throw new AppError(400, 'Choose an available provider and model.');
        json(200, { efforts: llm.get(selection.provider).describe(selection.model, 'default').reasoningEfforts });
        return true;
    }
    const input = async (id?: string) => {
        const value = await body();
        for (const field of ['summaryModel', 'issueInsightsModel']) {
            if (!value || !Object.hasOwn(value, field)) continue;
            if (field === 'issueInsightsModel' && context.plugins.getStatus('issue-insights').status !== 'active')
                throw new AppError(409, 'Enable Issue Insights to change its model.');
            const selection = parseModel(value[field]);
            if (selection) {
                if (!Object.hasOwn(context.ai.metadata().providers, selection.provider))
                    throw new AppError(400, 'Choose a saved provider.');
                const provider = llm.get(selection.provider);
                const version = profileVersion(provider);
                if (selection.profileVersion && selection.profileVersion !== version)
                    throw new AppError(409, 'The model profile changed. Select it again.');
                if (version) {
                    if (selection.model) throw new AppError(400, 'Use the model saved in the profile.');
                    selection.profileVersion = version;
                }
                const model = provider.destination?.model ?? selection.model;
                if (!model) throw new AppError(400, 'Enter a model ID.');
                if (!provider.describe(model, 'default').reasoningEfforts.includes(selection.effort ?? 'default'))
                    throw new AppError(400, 'This model does not support the selected reasoning effort.');
            }
            value[field] = selection;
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
