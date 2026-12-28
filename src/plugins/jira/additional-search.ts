import { PluginRouteConflict, type JiraCloudConnection } from '../../plugin-sdk';
import { descriptionText, jiraRedactor, requestJiraRead } from './client';

export class AdditionalAccessDenied extends PluginRouteConflict {}

export type Selection = { enabled: true; scopeVersion: string; summary: boolean; insights: boolean } &
    ({ mode: 'jql'; jql: string } | { mode: 'statuses'; statusIds: string[] });
export type CandidateIssue = {
    id: string; key: string; summary: string; description: string; descriptionTruncated?: true;
    statusId: string; status: string; type: string; updatedAt?: string;
};
const numeric = (id: unknown): id is string => typeof id === 'string' && /^\d{1,32}$/.test(id);
function invalid(): never {
    throw new PluginRouteConflict('Enter a balanced JQL condition. Use simple field names for ORDER BY and omit comments.');
}

// Only identify the boundary of the predicate. Jira validates the expression itself.
// Reject ambiguous escapes, unmatched delimiters and anything but a field list after ORDER BY.
function scopedExpression(text: string) {
    if (!text || text.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) invalid();
    let depth = 0, quote = '', order = 'ORDER BY id ASC';
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) {
            if (c === '\\') {
                const next = text[++i];
                if (next !== quote && next !== '\\') invalid();
            } else if (c === quote) quote = '';
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '(') depth++;
        else if (c === ')') { if (--depth < 0) invalid(); }
        else if (c === '\\' || c === ';' || c === '/' || c === '#' || text.startsWith('--', i)) invalid();
        else if ((c === 'o' || c === 'O') && !/[a-z0-9_]/i.test(text[i - 1] ?? '') &&
            /^order\s+by\b/i.test(text.slice(i))) {
            if (depth) invalid();
            order = text.slice(i);
            const fields = order.replace(/^order\s+by\s+/i, '').split(',');
            if (fields.some(field => !/^(?:[a-z][a-z0-9_.]*|cf\[\d+\]|"[^"\\]+")(?:\s+(?:asc|desc))?$/i.test(field.trim()))) invalid();
            text = text.slice(0, i).trim();
            break;
        }
    }
    if (depth || quote || !text || /^[()\s]+$/.test(text)) invalid();
    return '(' + text + ') ' + order;
}

export function selection(raw: unknown, scopeVersion: string, connection: JiraCloudConnection): Selection {
    const value = raw as Partial<Selection>;
    if (value?.enabled !== true || value.scopeVersion !== scopeVersion)
        throw new PluginRouteConflict('The Jira link or connection changed. Review the project and selection again.');
    const { summary, insights, mode } = value;
    if (typeof summary !== 'boolean' || typeof insights !== 'boolean' || !(summary || insights))
        throw new PluginRouteConflict('Choose Meeting Summary, Issue Insights or both.');
    const base = { enabled: true as const, scopeVersion, summary, insights };
    if (mode === 'statuses') {
        const ids = value.statusIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(numeric) || new Set(ids).size !== ids.length)
            throw new PluginRouteConflict('Choose between 1 and 100 Jira statuses.');
        return { ...base, mode, statusIds: [...ids] };
    }
    if (mode !== 'jql' || typeof value.jql !== 'string' || jiraRedactor(connection)(value.jql) !== value.jql) invalid();
    const jql = value.jql.trim();
    scopedExpression(jql);
    return { ...base, mode, jql };
}

export function query(projectId: string, config: Selection) {
    if (!numeric(projectId)) invalid();
    const condition = config.mode === 'jql' ? scopedExpression(config.jql) :
        'status IN (' + config.statusIds.join(', ') + ') ORDER BY id ASC';
    return 'project = ' + projectId + ' AND ' + condition;
}

function check(valid: unknown): asserts valid {
    if (!valid) throw new PluginRouteConflict('Jira returned invalid or out-of-scope issues. Check the linked project and filter.');
}
const clip = (s: string, max: number) => s.slice(0, max).replace(/[\uD800-\uDBFF]$/u, '');
const issueLimit = 50;
const byteLimit = 128 * 1024;

export async function collect(transport: typeof fetch, connection: JiraCloudConnection,
    project: { id: string; key: string }, config: Selection, signal: AbortSignal, guard: () => void, preview = false) {
    const jql = query(project.id, config);
    const filter = jiraRedactor(connection);
    const clean = (s: string) => filter(s).replaceAll(connection.email, '[redacted]');
    const issues: CandidateIssue[] = [];
    const tokens = new Set<string>();
    const reasons = new Set<string>();
    let token: string | undefined, bytes = 2, pages = 0;
    do {
        signal.throwIfAborted();
        guard();
        const maxResults = preview ? 1 : Math.min(25, issueLimit - issues.length);
        const result = await requestJiraRead(transport, connection, {
            kind: 'candidates', jql, page: { maxResults, nextPageToken: token },
        }, signal);
        signal.throwIfAborted();
        guard();
        if (result.code) {
            if (result.code === 'http' && [401, 403].includes(result.status))
                throw new AdditionalAccessDenied('Jira denied access to additional issues.');
            if (result.code === 'http' && result.status === 400)
                throw new PluginRouteConflict('Jira rejected this query. Check the JQL or selected statuses.');
            if (issues.length && (result.code === 'network' || result.code === 'response-too-large' ||
                result.code === 'http' && result.status >= 500)) {
                reasons.add('incomplete page');
                break;
            }
            throw new PluginRouteConflict('Could not load additional Jira issues. Check the connection and permissions.');
        }
        const data = result.data as { issues: unknown[]; nextPageToken?: string; isLast: boolean;
            warnings?: unknown[]; warningMessages?: unknown[] };
        token = data?.nextPageToken ?? undefined;
        check(Array.isArray(data?.issues) && data.issues.length <= maxResults && data.isLast === !token &&
            (token === undefined || typeof token === 'string' && /^[^\s\x00-\x1f\x7f]{1,8192}$/.test(token)));
        pages++;
        if (data.warnings?.length || data.warningMessages?.length) reasons.add('Jira warnings');
        for (const raw of data.issues) {
            const row = raw as { id: string; key: string; fields: { project: { id: string }; summary: string;
                description?: unknown; status: { id: string; name: string }; issuetype: { name: string }; updated?: string } };
            const f = row?.fields;
            check(f?.project?.id === project.id && numeric(row.id) && typeof row.key === 'string' &&
                /^[A-Z][A-Z0-9_]{0,127}-[1-9]\d{0,31}$/.test(row.key) && row.key.startsWith(project.key + '-') &&
                clean(row.key) === row.key && numeric(f.status?.id) && typeof f.status.name === 'string' &&
                typeof f.issuetype?.name === 'string' && typeof f.summary === 'string' &&
                (config.mode !== 'statuses' || config.statusIds.includes(f.status.id)));
            if (issues.some(item => item.id === row.id || item.key === row.key)) {
                reasons.add('results changed during paging');
                continue;
            }
            const adf = f.description as { type?: string; content?: unknown[] } | null;
            if (adf != null && typeof f.description !== 'string' && (adf.type !== 'doc' || !Array.isArray(adf.content)))
                reasons.add('description unavailable');
            const description = clean(descriptionText(f.description, clean)).trim();
            const item: CandidateIssue = {
                id: row.id, key: row.key, summary: clip(clean(f.summary), 512), description: clip(description, 1600),
                ...(description.length > 1600 && { descriptionTruncated: true }),
                statusId: f.status.id, status: clip(clean(f.status.name), 255), type: clip(clean(f.issuetype.name), 255),
                ...(typeof f.updated === 'string' && Number.isFinite(Date.parse(f.updated)) &&
                    { updatedAt: new Date(f.updated).toISOString() }),
            };
            if (item.descriptionTruncated || f.summary.length > 512 || f.status.name.length > 255 || f.issuetype.name.length > 255)
                reasons.add('text truncated');
            bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
            if (bytes <= byteLimit) issues.push(item);
            else reasons.add('size limit');
        }
        if (preview || bytes > byteLimit || !token) break;
        if (issues.length >= issueLimit || pages >= 5 || tokens.has(token)) {
            reasons.add('issue or page limit');
            break;
        }
        tokens.add(token);
    } while (token);
    return { issues, pages, reasons: [...reasons], status: reasons.size ? 'Partial' as const : 'Completed' as const };
}
