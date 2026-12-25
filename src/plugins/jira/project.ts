import { PluginRouteConflict, type JiraCloudConnection, type JiraProjectLink, type PluginContext, type SettingsPluginRoute } from '../../plugin-sdk';
import { jiraClient, savedConnection, siteUrl } from './client';

function projectStorageKey(projectId: unknown) {
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(projectId))
        throw Error('Invalid local project');
    return 'project-' + projectId;
}

function parseLink(value: unknown): JiraProjectLink | undefined {
    if (value === undefined) return;
    const saved = value as Partial<JiraProjectLink> | null;
    const site = siteUrl(saved?.site);
    if (!saved || !site || Object.keys(saved).some(k => !['site', 'id', 'key', 'name', 'revision'].includes(k)) ||
        typeof saved.id !== 'string' || !/^\d{1,32}$/.test(saved.id) ||
        typeof saved.key !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(saved.key) ||
        typeof saved.name !== 'string' || saved.name.length > 255 ||
        typeof saved.revision !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(saved.revision))
        throw Error('Invalid saved Jira project');
    return { site, id: saved.id, key: saved.key, name: saved.name, revision: saved.revision };
}

// V1 stores the local project identity in the scoped key, not in the JSON document.
export function readJiraProjectLinkV1(readScopedValue: (key: string) => unknown, localProjectId: string) {
    return parseLink(readScopedValue(projectStorageKey(localProjectId)));
}

function readLink(context: PluginContext, storageKey: string) {
    return parseLink(context.storage.read(storageKey));
}

function binding(context: PluginContext, input: unknown) {
    const { projectId, key, revision } = (input as { projectId?: unknown; key?: unknown; revision?: unknown }) ?? {};
    const storageKey = projectStorageKey(projectId);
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
