import { PluginRouteConflict, type JiraCloudConnection, type JiraCursor, type JiraOffset, type JiraSearch, type PluginContext } from '../../plugin-sdk';

const maxResponseBytes = 4 * 1024 * 1024;
const requestTimeout = 15000;
export const meetingCommentField = { id: 'customfield_17589', name: 'Meeting Assistant Comment' } as const;
const longTextType = 'com.atlassian.jira.plugin.system.customfieldtypes:longtext';

function emptyField(value: unknown): boolean {
    if (value === null || value === '') return true;
    const doc = value as { type?: string; version?: number; content?: unknown[] } | undefined;
    return doc?.type === 'doc' && doc.version === 1 && Array.isArray(doc.content) &&
        doc.content.every(node => {
            const paragraph = node as { type?: string; attrs?: unknown; content?: unknown[] } | null;
            return paragraph?.type === 'paragraph' && !paragraph.attrs &&
                (paragraph.content === undefined || (Array.isArray(paragraph.content) && !paragraph.content.length));
        });
}

export function siteUrl(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 2048) return;
    const match = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net)\/?$/i.exec(value.trim());
    return match && match[1].length <= 77 ? 'https://' + match[1].toLowerCase() : undefined;
}

export function parseConnection(input: unknown, saved?: JiraCloudConnection): JiraCloudConnection | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['baseUrl', 'email', 'apiToken'].includes(key))) return;
    const { baseUrl, email, apiToken } = input as Record<string, unknown>;
    const origin = siteUrl(baseUrl);
    const account = typeof email === 'string' ? email.trim() : '';
    if (!origin || account.length > 254 || !/^[^\s:@\u0000-\u001f\u007f]+@[^\s:@]+\.[^\s:@]+$/.test(account)) return;
    if (typeof apiToken !== 'string' || apiToken.length > 4096) return;
    const sameAccount = saved?.baseUrl === origin && saved.email === account;
    const token = apiToken.trim() || (sameAccount ? saved.apiToken : '');
    if (!token || /[\s\u0000-\u001f\u007f]/u.test(token)) return;
    return { baseUrl: origin, email: account, apiToken: token };
}

export function savedConnection(context: PluginContext) {
    const saved = context.jira?.connection.get();
    const validated = parseConnection(saved);
    if (saved && !validated) throw Error('Invalid saved Jira connection');
    return validated;
}

interface DocumentNode {
    type?: string;
    text?: string;
    content?: DocumentNode[];
}

export function descriptionText(value: unknown, redact: (text: string) => string): string {
    if (typeof value === 'string') return redact(value);
    // Keep one extra character so the caller can detect truncation.
    let remaining = 4001;
    const parts: string[] = [];
    function append(text: string) {
        parts.push(text.slice(0, remaining));
        remaining -= text.length;
    }
    function visit(node: DocumentNode, depth: number) {
        if (remaining <= 0 || depth > 30 || !node || typeof node !== 'object') return;
        if (node.type === 'text' && typeof node.text === 'string') append(redact(node.text));
        if (Array.isArray(node.content)) {
            for (const child of node.content) {
                if (remaining <= 0) break;
                visit(child, depth + 1);
            }
        }
        if (remaining > 0 && ['paragraph', 'heading', 'hardBreak', 'tableRow'].includes(node.type ?? '')) append('\n');
    }
    visit(value as DocumentNode, 0);
    return parts.join('');
}

function safeFailure(status: number): string {
    switch (status) {
        case 401: return 'Jira rejected the email or API token.';
        case 403: return 'Jira denied access.';
        case 404: return 'The Jira resource was not found or is unavailable.';
        case 429: return 'Jira rate limited the request. Try again later.';
        default: return 'Jira could not complete the request.';
    }
}

class ResponseTooLarge extends Error {}

async function boundedJson(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) throw Error();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
            size += value.byteLength;
            if (size > maxResponseBytes) throw new ResponseTooLarge();
            chunks.push(Buffer.from(value));
        }
    }
    finally { await reader.cancel().catch(() => {}); }
}

function authorization(config: JiraCloudConnection) {
    return 'Basic ' + Buffer.from(config.email + ':' + config.apiToken).toString('base64');
}

export function jiraRedactor(config: JiraCloudConnection) {
    const encoded = authorization(config).slice(6);
    return (text: string) => text.replaceAll(encoded, '[redacted]').replaceAll(config.apiToken, '[redacted]');
}

function retryAfterMs(value: string | null) {
    if (!value) return;
    if (/^\d+$/.test(value)) {
        const ms = Number(value) * 1000;
        if (Number.isSafeInteger(ms)) return ms;
    } else if (new Date(value).toUTCString() === value && Number.isFinite(Date.parse(value))) {
        return Math.max(0, Date.parse(value) - Date.now());
    }
}

const issueFields = ['project', 'summary', 'issuetype', 'priority', 'resolution', 'status', 'created', 'updated'];

type JiraRead =
    | { kind: 'project' | 'statuses' | 'issue'; id: string }
    | { kind: 'types'; id: string; level?: 1 }
    | { kind: 'priorities'; id: string; page: JiraOffset }
    | { kind: 'resolutions'; page: JiraOffset }
    | { kind: 'history'; id: string; page: JiraOffset }
    | { kind: 'candidates'; jql: string; page: JiraCursor }
    | { kind: 'search'; id: string; search: JiraSearch }
    | { kind: 'issues'; ids: string[] }
    | { kind: 'changes'; ids: string[]; page: JiraCursor };

function readRequest(op: JiraRead): { path: string; body?: object } {
    const numeric = (id: string) => typeof id === 'string' && /^\d{1,32}$/.test(id);
    const invalid = () => { throw Error('Invalid Jira read parameters'); };
    if ('id' in op && !numeric(op.id) && !(op.kind === 'project' && /^[A-Z][A-Z0-9_]{0,127}$/.test(op.id))) invalid();
    if ('ids' in op && !op.ids.every(numeric)) invalid();
    const offset = (p: JiraOffset) => {
        if (!Number.isSafeInteger(p.startAt) || !Number.isSafeInteger(p.maxResults)) invalid();
        return 'startAt=' + p.startAt + '&maxResults=' + p.maxResults;
    };
    const cursor = (p: JiraCursor) => ({ maxResults: p.maxResults, nextPageToken: p.nextPageToken });
    switch (op.kind) {
        case 'project': return { path: 'project/' + encodeURIComponent(op.id) };
        case 'types': return { path: 'issuetype/project?projectId=' + encodeURIComponent(op.id) +
            (op.level === 1 ? '&level=1' : '') };
        case 'issue': return { path: 'issue/' + encodeURIComponent(op.id) + '?fields=' + issueFields.join(',') };
        case 'statuses': return { path: 'project/' + encodeURIComponent(op.id) + '/statuses' };
        case 'priorities': return { path: 'priority/search?projectId=' + encodeURIComponent(op.id) + '&' + offset(op.page) };
        case 'resolutions': return { path: 'resolution/search?' + offset(op.page) };
        case 'history': return { path: 'issue/' + encodeURIComponent(op.id) + '/changelog?' + offset(op.page) };
        case 'issues': return { path: 'issue/bulkfetch', body: { issueIdsOrKeys: op.ids, fields: issueFields } };
        case 'changes': return { path: 'changelog/bulkfetch', body: {
            issueIdsOrKeys: op.ids, fieldIds: ['status'], ...cursor(op.page),
        } };
        case 'candidates': return { path: 'search/jql', body: {
            jql: op.jql, fields: ['project', 'summary', 'description', 'status', 'issuetype', 'updated'], ...cursor(op.page),
        } };
        case 'search': {
            const q = op.search;
            if (q.statusIds && !q.statusIds.every(numeric)) invalid();
            const date = (value: string) => {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid();
                return '"' + value.replaceAll('-', '/') + '"';
            };
            const statuses = q.statusIds ? ' AND status IN (' + q.statusIds.join(', ') + ')' : '';
            const predicate = q.mode === 'changed' ? 'status CHANGED DURING (' + date(q.start) + ', ' + date(q.end) + ')'
                : 'updated >= ' + date(q.start);
            const jql = 'project = ' + op.id + statuses + ' AND ' + predicate + ' ORDER BY id ASC';
            return { path: 'search/jql', body: { jql, fields: issueFields, ...cursor(q) } };
        }
    }
}

async function readJson(transport: typeof fetch, url: string, headers: Record<string, string>, deadline: AbortSignal, body?: object) {
    let received = false;
    try {
        deadline.throwIfAborted();
        const response = await transport(url, {
            headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
            ...(body && { method: 'POST', body: JSON.stringify(body) }),
            redirect: 'error', signal: deadline,
        });
        received = true;
        if (!response.ok || response.redirected) {
            void response.body?.cancel().catch(() => {});
            return { code: 'http', status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after')) } as const;
        }
        return { data: await boundedJson(response) } as const;
    } catch (error) {
        if (deadline.aborted) return { code: 'aborted' } as const;
        if (error instanceof ResponseTooLarge) return { code: 'response-too-large' } as const;
        return { code: received ? 'invalid-response' : 'network' } as const;
    }
}

/** Host-only wire primitive. Deadlines are per call, including response consumption. */
export async function requestJiraRead(transport: typeof fetch, config: JiraCloudConnection, op: JiraRead, signal: AbortSignal) {
    const connection = parseConnection(config);
    if (!connection) throw Error('Invalid saved Jira connection');
    const { path, body } = readRequest(op);
    const headers = { Authorization: authorization(connection), Accept: 'application/json' };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]);
    let cancel!: () => void;
    const stopped = new Promise<{ code: 'aborted' | 'timeout' }>(resolve => {
        cancel = () => resolve({ code: signal.aborted ? 'aborted' : 'timeout' });
        if (deadline.aborted) cancel();
        else deadline.addEventListener('abort', cancel, { once: true });
    });
    try {
        return await Promise.race([stopped, readJson(transport, connection.baseUrl + '/rest/api/3/' + path, headers, deadline, body)]);
    } finally { deadline.removeEventListener('abort', cancel); }
}

export function jiraClient(transport: typeof fetch, config: JiraCloudConnection, signal: AbortSignal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]);
    const redact = jiraRedactor(config);
    const headers = { Authorization: authorization(config), Accept: 'application/json' };
    async function request(path: string) {
        const result = await readJson(transport, config.baseUrl + path, headers, deadline);
        if (!result.code) return { data: result.data } as const;
        if (result.code === 'http') return { message: safeFailure(result.status), status: result.status } as const;
        return { message: deadline.aborted ? 'The Jira request timed out or was cancelled.' : 'Could not read the Jira response.' } as const;
    }
    return {
        async emptyMeetingCommentIssue(key: string) {
            const path = '/rest/api/3/issue/' + encodeURIComponent(key);
            const { id: fieldId, name } = meetingCommentField;
            // Jira Cloud's editmeta lists screen fields. The normal issue update API also accepts associated fields outside that screen.
            const result = await request(path + '?fields=' + fieldId + '&expand=names,schema');
            if (result.message) throw new PluginRouteConflict(result.message);
            const issue = result.data as {
                id?: unknown; key?: unknown; fields?: Record<string, unknown>; names?: Record<string, string>;
                schema?: Record<string, { type?: unknown; custom?: unknown }>;
            } | null;
            if (issue?.key !== key || typeof issue.id !== 'string' || !/^\d{1,32}$/.test(issue.id))
                throw new PluginRouteConflict('The Jira issue could not be verified. Refresh the Jira issue list.');
            const schema = issue.schema?.[fieldId];
            if (!issue.fields || !Object.hasOwn(issue.fields, fieldId) || issue.names?.[fieldId] !== name ||
                schema?.type !== 'string' || schema.custom !== longTextType)
                throw new PluginRouteConflict('Meeting Assistant Comment could not be verified on this Jira issue.');
            const value = issue.fields[fieldId];
            if (!emptyField(value))
                throw new PluginRouteConflict('Meeting Assistant Comment already has a value.');
            return issue.id;
        },
        async setMeetingComment(issueId: string, text: string) {
            // This specific field is configured as Plain paragraph and expects a string.
            const unknown = () => new PluginRouteConflict('Jira did not confirm the update. Check Meeting Assistant Comment in Jira before trying again.');
            deadline.throwIfAborted();
            let response: Response;
            try {
                response = await transport(config.baseUrl + '/rest/api/3/issue/' + encodeURIComponent(issueId), {
                    method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ fields: { [meetingCommentField.id]: text } }),
                    redirect: 'error', signal: deadline,
                });
            } catch { throw unknown(); }
            if (response.status === 400) {
                const result = await boundedJson(response).catch(() => undefined) as { errors?: Record<string, unknown> } | undefined;
                if (result?.errors && Object.hasOwn(result.errors, meetingCommentField.id))
                    throw new PluginRouteConflict('Jira rejected the value for Meeting Assistant Comment. Check the field configuration for this issue.');
            } else {
                void response.body?.cancel().catch(() => {});
            }
            if (response.status === 200 || response.status === 204) return;
            if (response.status >= 400 && response.status < 500 && response.status !== 408)
                throw new PluginRouteConflict(safeFailure(response.status));
            throw unknown();
        },
        async project(key: string) {
            const result = await request('/rest/api/3/project/' + encodeURIComponent(key));
            if (result.message) return { message: result.message };
            const project = result.data as { id?: unknown; key?: unknown; name?: unknown } | null;
            if (typeof project?.id !== 'string' || !/^\d{1,32}$/.test(project.id) ||
                typeof project.key !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(project.key) ||
                redact(project.key) !== project.key || typeof project.name !== 'string')
                return { message: 'Jira returned invalid project details.' };
            return { project: { id: project.id, key: project.key, name: redact(project.name).slice(0, 255) } };
        },
        async projectStatuses(id: string) {
            const result = await request('/rest/api/3/project/' + encodeURIComponent(id) + '/statuses');
            if (result.message) return { message: result.message };
            if (!Array.isArray(result.data)) return { message: 'Jira returned invalid project statuses.' };
            const issueTypes = [];
            for (const type of result.data) {
                if (typeof type?.name !== 'string' || !Array.isArray(type.statuses))
                    return { message: 'Jira returned invalid project statuses.' };
                const statuses = [];
                for (const status of type.statuses) {
                    if (typeof status?.name !== 'string') return { message: 'Jira returned invalid project statuses.' };
                    statuses.push(redact(status.name).slice(0, 255));
                }
                issueTypes.push({ name: redact(type.name).slice(0, 255), statuses });
            }
            return { issueTypes };
        },
        async check() {
            const result = await request('/rest/api/2/myself');
            if (result.message) return { valid: false, message: result.message };
            const account = result.data as { accountId?: unknown } | null;
            return typeof account?.accountId === 'string' && account.accountId
                ? { valid: true, message: 'Jira connection successful.' }
                : { valid: false, message: 'Jira did not return an authenticated account.' };
        },
        async issue(key: string, identity?: { projectId: string; accept(id: string): void; deny?(): void }) {
            const result = await request('/rest/api/3/issue/' + encodeURIComponent(key) +
                '?fields=summary,status,description' + (identity ? ',project' : ''));
            const issue = result.data as { key?: unknown; id?: unknown; fields?: {
                project?: { id?: unknown };
                summary?: unknown; status?: { name?: unknown }; description?: unknown;
            } } | undefined;
            const fields = issue?.fields;
            if ([401, 403, 404].includes(result.status ?? 0) ||
                (typeof fields?.project?.id === 'string' && fields.project.id !== identity?.projectId))
                identity?.deny?.();
            if (!fields || typeof fields.summary !== 'string') return;
            if (identity && fields.project?.id === identity.projectId && issue?.key === key &&
                typeof issue.id === 'string' && /^[1-9][0-9]{0,31}$/.test(issue.id)) identity.accept(issue.id);
            const canonicalKey = typeof issue?.key === 'string' && issue.key.length <= 128 &&
                /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(issue.key) ? issue.key : key;
            const text = descriptionText(fields.description, redact);
            const clipped = text.slice(0, 4000);
            return {
                key,
                url: config.baseUrl + '/browse/' + canonicalKey,
                summary: redact(fields.summary).slice(0, 1000),
                status: typeof fields.status?.name === 'string' ? redact(fields.status.name).slice(0, 200) : null,
                description: redact(typeof fields.description === 'string' ? clipped : clipped.trim()),
                ...(text.length > clipped.length && { descriptionTruncated: true as const }),
            };
        },
        get expired() { return deadline.aborted; },
    };
}
