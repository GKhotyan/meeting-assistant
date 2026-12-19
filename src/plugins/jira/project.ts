import { PluginRouteConflict, type JiraCloudConnection, type PluginContext, type SettingsPluginRoute } from '../../plugin-sdk';
import { jiraClient, savedConnection } from './client';

interface ProjectLink {
    site: string;
    id: string;
    key: string;
    name: string;
    revision: string;
}

function readLink(context: PluginContext, storageKey: string): ProjectLink | undefined {
    const saved = context.storage.read(storageKey) as ProjectLink | undefined;
    if (saved !== undefined && (typeof saved?.site !== 'string' || typeof saved.id !== 'string' ||
        !/^\d{1,32}$/.test(saved.id) || typeof saved.key !== 'string' || typeof saved.name !== 'string' ||
        typeof saved.revision !== 'string'))
        throw Error('Invalid saved Jira project');
    return saved;
}

function binding(context: PluginContext, input: unknown) {
    const { projectId, key, revision } = (input as { projectId?: unknown; key?: unknown; revision?: unknown }) ?? {};
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(projectId))
        throw Error('Invalid local project');
    const storageKey = 'project-' + projectId;
    return { storageKey, saved: readLink(context, storageKey), key, revision };
}

export function meetingProjectKey(context: PluginContext, meetingId: string) {
    const projectId = context.jira?.projectId?.(meetingId);
    if (!projectId) return;
    const { saved } = binding(context, { projectId });
    if (saved && saved.site === savedConnection(context)?.baseUrl) return saved.key;
}

function checkCurrent(context: PluginContext, storageKey: string, revision: string | undefined, connection: JiraCloudConnection) {
    const current = savedConnection(context);
    if (current?.baseUrl !== connection.baseUrl || current.email !== connection.email || current.apiToken !== connection.apiToken ||
        readLink(context, storageKey)?.revision !== revision)
        throw new PluginRouteConflict('The Jira connection or project link changed. Reopen this tab and try again.');
}

export function projectRoutes(transport: typeof fetch): SettingsPluginRoute[] {
    return [
        {
            scope: 'settings', path: 'project-link', method: 'GET',
            handle(context, input) {
                const { saved } = binding(context, input);
                const connection = savedConnection(context);
                return {
                    configured: Boolean(connection),
                    project: saved && saved.site === connection?.baseUrl
                        ? { key: saved.key, name: saved.name, revision: saved.revision } : null,
                };
            },
        },
        {
            scope: 'settings', path: 'project-link', method: 'PUT', timeoutMs: 16000,
            async handle(context, input, signal) {
                const { storageKey, saved, key } = binding(context, input);
                const connection = savedConnection(context);
                if (!connection) throw new PluginRouteConflict('Save a Jira connection first.');
                if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(key))
                    throw new PluginRouteConflict('Enter a Jira project key.');
                const result = await jiraClient(transport, connection, signal).project(key);
                if (!result.project) throw new PluginRouteConflict(result.message);
                signal.throwIfAborted();
                checkCurrent(context, storageKey, saved?.revision, connection);
                const { id, key: canonicalKey, name } = result.project;
                const project = { key: canonicalKey, name, revision: crypto.randomUUID() };
                context.storage.write(storageKey, { site: connection.baseUrl, id, ...project });
                return { configured: true, project };
            },
        },
        {
            scope: 'settings', path: 'project-statuses', method: 'POST', timeoutMs: 16000,
            async handle(context, input, signal) {
                const { storageKey, saved, revision } = binding(context, input);
                const connection = savedConnection(context);
                if (!connection) throw new PluginRouteConflict('Save a Jira connection first.');
                if (saved?.site !== connection.baseUrl)
                    throw new PluginRouteConflict('Link a project on the configured Jira site first.');
                if (revision !== saved.revision)
                    throw new PluginRouteConflict('The Jira project link changed. Reopen this tab and try again.');
                const result = await jiraClient(transport, connection, signal).projectStatuses(saved.id);
                checkCurrent(context, storageKey, revision, connection);
                if (!result.issueTypes) throw new PluginRouteConflict(result.message);
                return { issueTypes: result.issueTypes };
            },
        },
    ];
}
