import { PluginRouteConflict, type JiraCloudConnection, type PluginContext } from '../../plugin-sdk';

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

function siteUrl(value: unknown): string | undefined {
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

function descriptionText(value: unknown, redact: (text: string) => string): string {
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
            if (size > maxResponseBytes) throw Error();
            chunks.push(Buffer.from(value));
        }
    }
    finally { await reader.cancel().catch(() => {}); }
}

export function jiraClient(transport: typeof fetch, config: JiraCloudConnection, signal: AbortSignal) {
    const authorization = 'Basic ' + Buffer.from(config.email + ':' + config.apiToken).toString('base64');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]);
    const redact = (text: string) => text.replaceAll(authorization.slice(6), '[redacted]').replaceAll(config.apiToken, '[redacted]');
    const headers = { Authorization: authorization, Accept: 'application/json' };
    async function request(path: string) {
        try {
            deadline.throwIfAborted();
            const response = await transport(config.baseUrl + path, {
                headers,
                redirect: 'error', signal: deadline,
            });
            if (!response.ok) {
                await response.body?.cancel();
                return { message: safeFailure(response.status) } as const;
            }
            return { data: await boundedJson(response) } as const;
        }
        catch {
            return { message: deadline.aborted ? 'The Jira request timed out or was cancelled.' : 'Could not read the Jira response.' } as const;
        }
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
        async issue(key: string) {
            const result = await request('/rest/api/3/issue/' + encodeURIComponent(key) + '?fields=summary,status,description');
            const issue = result.data as { key?: unknown; fields?: {
                summary?: unknown; status?: { name?: unknown }; description?: unknown;
            } } | undefined;
            const fields = issue?.fields;
            if (!fields || typeof fields.summary !== 'string') return;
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
