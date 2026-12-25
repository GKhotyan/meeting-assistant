export const day = 86_400_000;
export const range = { startMs: Date.UTC(2026, 6, 1), endMs: Date.UTC(2026, 7, 1) };
export const now = Date.UTC(2026, 7, 2);
export const project = { id: '27', key: 'EX', name: 'Example' };
const site = 'https://fixture.atlassian.net';
const types = ['Task', 'Feature', 'Child', 'Custom'].map((name, i) => ({
    id: String(i + 1), name, subtask: i === 2, hierarchyLevel: [0, 1, -1, 0][i],
}));
const priorities = [{ id: '1', name: 'Standard' }, { id: '2', name: 'High' }];
const resolutions = [{ id: '1', name: 'Fixed' }, { id: '2', name: 'Cancelled' }];
export const working = ['101','102','103','104','105','106','107'];
const names = ['BACKEND DEV', 'BACKEND DONE', 'FRONT DEV', 'FRONT REVIEW', 'READY FOR TEST', 'In Test', 'Reopened'];
function status(id: string) {
    const done = id === '8' || id === '9';
    return { id, name: names[working.indexOf(id)] ?? (id === '8' ? 'Done' : 'Closed'),
        statusCategory: { id: done ? '3' : '4', key: done ? 'done' : 'indeterminate', name: done ? 'Done' : 'Working' } };
}

export function issue(id: number, days = 1, end = range.startMs + 10 * day, type = 1,
    chain = ['101', '8'], durations = [days * day]) {
    const created = end - durations.reduce((sum, ms) => sum + ms, 0);
    let at = created;
    const history = durations.map((ms, index) => ({
        id: String(index + 1), created: new Date(at += ms).toISOString(),
        items: [{ fieldId: 'status', from: chain[index], to: chain[index + 1],
            fromString: status(chain[index]).name, toString: status(chain[index + 1]).name }],
    }));
    return { id: String(id), key: 'EX-' + id, fields: {
        project: { id: project.id }, summary: 'Synthetic ' + id, issuetype: { ...types[type - 1] },
        status: status(chain.at(-1)!), priority: priorities[0] as typeof priorities[number] | null,
        resolution: null as typeof resolutions[number] | null, created: new Date(created).toISOString(),
        updated: new Date(end).toISOString(),
    }, history };
}
export function sampleIssues() {
    const rows = [0.25, 1, 2, 9].map((days, i) => issue(i + 1, days));
    rows[0].fields.priority = null;
    rows[1].fields.priority = priorities[1];
    const nave = issue(5, 0, undefined, 4, [...working, '8'],
        [30384, 2165, 23234, 9827, 27, 1538, 4102].map(n => n * 60000));
    const cancelled = issue(6, 1);
    cancelled.fields.resolution = resolutions[1];
    return [...rows, nave, cancelled, issue(7, 100, undefined, 2), issue(8, 1, undefined, 3)];
}

type Row = ReturnType<typeof issue>;
type Call = { path: string; params: URLSearchParams; body: { issueIdsOrKeys: string[]; jql: string;
    maxResults: number; nextPageToken?: string }; signal: AbortSignal };
export function fixture(rows: Row[] = sampleIssues()) {
    const calls: Call[] = [];
    const jira = {
        calls, rows, types: structuredClone(types),
        groups: types.map((type, i) => ({ ...type, statuses: [...(i ? ['101'] : working), '8', '9'].map(status) })),
        link: { ...project, site, revision: 'v1' } as typeof project & { site: string; revision: string } | undefined,
        connection: { baseUrl: site, email: 'synthetic@example.invalid', apiToken: 'test-secret-only' },
        getConnection: () => jira.connection,
        projectExists: (id: string) => ['local','second','third'].includes(id),
        readScopedValue: () => jira.link,
        override: undefined as ((call: Call) => Response | void | Promise<Response | undefined>) | undefined,
        jiraFetch: async (url: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
            const { pathname, searchParams: params } = new URL(String(url));
            const path = pathname.slice('/rest/api/3/'.length);
            const body = JSON.parse(String(init?.body ?? '{}'));
            const call = { path, params, body, signal: init!.signal! };
            calls.push(call);
            const override = await jira.override?.(call);
            if (override) return override;
            const offset = (values: unknown[]) => {
                const startAt = Number(params.get('startAt')), maxResults = Number(params.get('maxResults'));
                return Response.json({ values: values.slice(startAt, startAt + maxResults), startAt, maxResults, total: values.length });
            };
            const fields = ({ history, ...row }: Row) => row;
            if (path === 'project/27' || path === 'project/EX') return Response.json(project);
            if (path === 'issuetype/project') return Response.json(params.has('level') ? [jira.types[1]] : jira.types);
            if (path === 'project/27/statuses') return Response.json(jira.groups);
            if (path === 'priority/search') return offset(priorities);
            if (path === 'resolution/search') return offset(resolutions);
            if (path === 'search/jql') {
                const ids = /status IN \(([^)]+)\)/.exec(body.jql)?.[1].split(', ');
                const found = jira.rows.filter(row => row.fields.project.id === project.id && (!ids || ids.includes(row.fields.status.id)));
                const start = Number(body.nextPageToken ?? 0), next = start + body.maxResults;
                return Response.json({ issues: found.slice(start, next).map(fields), isLast: next >= found.length,
                    nextPageToken: next < found.length ? String(next) : undefined });
            }
            const batch = jira.rows.filter(row => body.issueIdsOrKeys?.includes(row.id));
            if (path === 'issue/bulkfetch') return Response.json({ issues: batch.map(fields), issueErrors: [] });
            if (path === 'changelog/bulkfetch') return Response.json({
                issueChangeLogs: batch.map(row => ({ issueId: row.id, changeHistories: row.history })),
            });
            const row = jira.rows.find(row => path.split('/')[1] === row.id);
            if (path.startsWith('issue/') && !row) return new Response(null, { status: 404 });
            if (row && path.endsWith('/changelog')) return offset(row.history);
            if (row && path === 'issue/' + row.id) return Response.json(fields(row));
            return new Response(null, { status: 400 });
        },
    };
    return jira;
}
