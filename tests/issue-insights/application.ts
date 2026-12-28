import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../../src/core/meetings/controller';
import { Projects } from '../../src/core/projects/projects';
import { composeServices } from '../../src/server/composition';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import type { Access } from '../../src/infrastructure/storage/issue-insights/contracts';
import { fixture, issue, range } from '../plugins/jira-analytics-fixtures';
import { ok, packet, signal, text } from './fixture';

export const plugin = 'issue-insights', analytics = 'jira-analytics';
export const task = '1234';
export function archive(root: string, count = 5) {
    const projects = new Projects(root);
    const project = projects.create('PIM').id, other = projects.create('Other').id;
    const mids: string[] = [], dirs: string[] = [];
    const rules = [{ id: 'daily', projectId: project, summaryPrompt: '', name: 'Daily' }];
    projects.rememberDeletedSchedule('old', project);
    const createdMs = (i: number) => range.endMs + i * 3600000;
    for (let i = 0; i < count; i++) {
        const mid = randomUUID();
        const dir = join(root, 'recordings', i % 2 ? 'Meeting_' + mid : mid);
        mkdirSync(dir, { recursive: true });
        mids.push(mid);
        dirs.push(dir);
        const date = new Date(createdMs(i)).toISOString();
        const provider = [undefined, 'deepgram', 'whisper', 'gigaam'][i % 4];
        const transcript = {
            audioFile: 'audio.webm', audioFileId: 'audio', createdAt: date, provider,
            model: !provider || provider === 'deepgram' ? 'nova-3' : provider,
            language: 'en', diarize: false, text, segments: [{ text, start: 0.1, end: 0.2 }],
        };
        writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript }));
        writeFileSync(join(dir, 'audio.webm'), 'audio');
        writeFileSync(join(dir, 'session.json'), JSON.stringify({
            id: mid, status: 'completed', createdAt: date, endedAt: date,
            ...i === 1 ? { scheduleId: 'daily' } : i === 2 ? { scheduleId: 'old' } : { projectId: project },
            files: [{ id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready', startedAtMs: createdMs(i), bytes: 5 }],
        }));
    }
    const jira = fixture([{ ...issue(1234), key: 'PIM-1234' }]);
    const connection = jiraConnection(root);
    connection.save(jira.connection);
    function start(options: ConstructorParameters<typeof Controller>[5] = {}, aiFetch?: typeof fetch) {
        const controller = new Controller(root, () => assert.fail('Unexpected recording'), undefined, undefined, undefined, options);
        const services = composeServices(controller, { jiraFetch: jira.jiraFetch,
            schedules: () => rules, aiFetch: aiFetch ?? (async () => assert.fail('Unexpected LLM request')),
            deepgramFetch: async () => assert.fail('Unexpected STT request') });
        return { controller, services, api: services.issueInsights, plugins: services.plugins };
    }
    return { project, other, mids, dirs, jira, connection, start, createdMs, rules,
        file: join(root, 'plugins/issue-insights/insights.sqlite'), marker: join(root, 'settings/issue-insights.json') };
}

export async function provision(app: ReturnType<ReturnType<typeof archive>['start']>, project: string, projectKey = 'EX') {
    const { plugins, api } = app;
    assert.equal((await plugins.setEnabled(plugin, true)).status, 'active');
    await plugins.setEnabled(analytics, true);
    const route = (path: string, method = 'GET', value = {}) =>
        plugins.routeProject(analytics, path, project, method, async () => value) as Promise<Record<string, any>>;
    async function job(input: { action: string; [key: string]: string }) {
        const { formVersion } = await route('form', 'GET', input);
        const { runId } = await route(input.action, 'POST', { ...input, formVersion });
        for (let i = 0; i < 500; i++) {
            const progress = await route('progress', 'GET', { runId });
            if (progress.status === 'running') { await delay(10); continue; }
            assert.equal(progress.status, 'succeeded', JSON.stringify(progress));
            return progress.resultRevision;
        }
        assert.fail('Mock Jira job timed out');
    }
    const draftRevision = await job(projectKey ? { action: 'discover', key: projectKey } : { action: 'discover' });
    const state = await route('state');
    await route('binding', 'PUT', { draftRevision, expectedBindingRevision: state.bindingRevision, confirmedProjectId: '27' });
    const { bindingRevision, prefsRevision, catalogRevision } = await route('state');
    await job({ action: 'sync', bindingRevision, prefsRevision, catalogRevision,
        start: new Date(range.startMs).toISOString(), end: new Date(range.endMs).toISOString() });
    return ok(api.access(project, signal));
}

export async function prepared(api: ReturnType<typeof composeServices>['issueInsights'], access: Access, mid: string) {
    const { input, createdMs, source } = await ok(api.prepare({ mid, access, signal }));
    const data = packet({ body: 'Observation ' + mid }, {
        link: 'verified', method: 'direct', issueId: task, verifiedKey: 'PIM-1234', checkedMs: access.checkedMs,
    });
    data.observations[0].evidence[0].audioStartMs = source.audioStartMs;
    return { signal, access, mid, packet: data, input, createdMs, expectedRev: 0, expectedEdit: 0,
        expectedPreviousRun: null as string | null, run: randomUUID() };
}
