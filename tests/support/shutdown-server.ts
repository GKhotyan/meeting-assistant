import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { transcriptFingerprint } from '../../src/core/summary/source';
import { DEFAULT_SUMMARY_PROMPT } from '../../src/core/summary/prompt';
import { Controller } from '../../src/core/meetings/controller';
import { Scheduler } from '../../src/core/scheduling/schedules';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { webhookConnection } from '../../src/infrastructure/settings/outgoing-webhooks';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { createApp } from '../../src/server/app';
import { composeServices } from '../../src/server/composition';
import { installShutdown } from '../../src/server/shutdown';

const [root, stage] = process.argv.slice(2);
const dir = join(root, 'recordings', 'demo');
const event = (name: string) => fs.appendFileSync(join(root, 'events'), name + '\n');
const ready = () => process.send!('ready');
const createdAt = '2026-01-01T10:00:00Z';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const write = (name: string, value: unknown) => fs.writeFileSync(join(dir, name + '.json'), JSON.stringify(value));
const controllerInput = { botName: 'Test', meetingUrl: 'https://zoom.us/j/12345678901' };
let release!: () => void;
const stopping = new Promise<void>(resolve => { release = resolve; });

async function pause(signal: AbortSignal) {
    ready();
    if (['upload', 'llm-timeout', 'jira-timeout', 'webhook'].includes(stage)) {
        await once(signal, 'abort');
        event('abort');
        if (stage === 'upload') {
            await delay(20);
            event('upload closed');
        }
        if (stage === 'llm-timeout') await new Promise(() => {}); // Ignore cancellation.
        throw Error('Cancelled');
    }
    await stopping;
    await delay(30);
    signal.throwIfAborted();
}

async function main() {
    fs.mkdirSync(dir, { recursive: true });
    const data = Buffer.alloc(256 * 1024);
    fs.writeFileSync(join(dir, 'audio.webm'), data);
    write('session', { id: 'demo', status: 'completed', createdAt, files: [
        { id: 'audio', kind: 'audio', status: 'ready', name: 'audio.webm', bytes: data.length },
    ] });
    const long = stage === 'extract' || stage === 'merge';
    const transcript = { createdAt, model: 'nova-3', audioFileId: 'audio', audioFile: 'audio.webm',
        language: 'en', diarize: false, segments: [], text: long ? 'speech '.repeat(3500) : 'Old transcript' };
    write('transcription', { status: 'completed', transcript });
    write('summary', { status: 'completed', result: { text: 'Old summary', provider: 'mock', model: 'mock',
        prompt: '', transcriptHash: 'old', createdAt } });
    const controller = new Controller(root, () => {
        assert.ok(stage === 'recording' || stage === 'stuck');
        const worker = spawn(process.execPath, ['-e', `
            process.on('message', ({type}) => {
                if (type === 'start') process.send({type:'status',status:'recording'});
                if (type === 'stop') {
                    process.send({type:'done',files:[]});
                    setTimeout(() => process.exit(0), 60);
                }
            });
            process.on('disconnect', () => process.exit(2));
        `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        worker.on('message', (message: any) => {
            if (message.type === 'status') setImmediate().then(ready);
            else event('stop');
        });
        worker.once('exit', code => event(code === 0 ? 'worker exit' : 'worker failure'));
        return worker;
    });
    const services = composeServices(controller, {
        deepgramFetch: async (_, init) => {
            const stream = init!.body as unknown as fs.ReadStream;
            for await (const chunk of stream) {
                if (stage === 'upload') {
                    assert.ok(chunk.length < data.length);
                    await pause(init!.signal!);
                }
            }
            await pause(init!.signal!);
            return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'New transcript' }] }] } });
        },
        aiFetch: async (_, init) => {
            event('request');
            const { messages } = JSON.parse(String(init!.body));
            const merging = messages[1].content.startsWith('ORDERED NOTES:');
            if (stage === 'overview' || stage === 'llm-timeout' || stage === 'extract' || (stage === 'merge' && merging))
                await pause(init!.signal!);
            const content = stage === 'overview' ? JSON.stringify({ answer: 'New answer', meetingIds: ['demo'] }) : 'New summary';
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
        },
        jiraFetch: async (_, init) => {
            assert.ok(stage.startsWith('jira'));
            if (init?.method === 'PUT') {
                event('jira write');
                return new Response(null, { status: 204 });
            }
            await pause(init!.signal!);
            return Response.json({
                id: '1', key: 'DEMO-1', fields: { customfield_17589: null },
                names: { customfield_17589: 'Meeting Assistant Comment' },
                schema: { customfield_17589: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:longtext' } },
            });
        },
    });
    await services.ready;
    const scheduler = new Scheduler(root, controller);
    const server = createApp(controller, { publicDir: 'public', services, scheduler });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    if (stage === 'deadline') scheduler.stop = () => new Promise(() => {});
    if (stage === 'stuck') services.zoom.close = () => new Promise(() => {});
    installShutdown(controller, scheduler, services, server, { drainMs: 300, cleanupMs: 1000, limitMs: 1500 });
    process.once('SIGTERM', () => {
        event('shutdown');
        release();
        if (stage === 'recording') process.kill(process.pid, 'SIGINT');
    });

    if (stage === 'deadline') return ready();
    if (stage === 'recording' || stage === 'stuck') return controller.startSession(controllerInput);
    if (stage === 'webhook') {
        webhookConnection(root).save({ url: 'https://receiver.invalid/', token: 'fixture', mapping: [{ field: 'summary', key: 'summary' }] });
        globalThis.fetch = async (_, init) => { await pause(init!.signal!); return new Response(); };
        await services.plugins.setEnabled('outgoing-webhooks', true);
        const { formVersion } = await services.plugins.route('outgoing-webhooks', 'status', 'demo') as { formVersion: string };
        return services.plugins.route('outgoing-webhooks', 'send', 'demo', 'POST', async () => ({ formVersion })).catch(() => {});
    }
    if (stage === 'upload' || stage === 'transcription') {
        services.deepgram.save('fixture');
        return services.transcriptions.start('demo', {
            formVersion: services.transcriptions.form('demo', ['deepgram']).destinations[0].formVersion,
        });
    }
    if (stage === 'save') {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            if (String(to).endsWith('/demo/summary.json') && JSON.parse(fs.readFileSync(from, 'utf8')).status === 'completed')
                process.kill(process.pid, 'SIGTERM'); // Between closing the temporary file and atomic publication.
            rename(from, to);
        };
    }
    const { id } = services.compatibleModels.save(undefined, { name: 'Test', model: 'mock', baseUrl: 'https://ai.invalid/v1' });
    services.ai.select(id);
    if (stage === 'overview') {
        const meetings = [{ id: 'demo', meetingName: 'Demo', createdAt }];
        const range = { start: '2025-12-01T00:00:00Z', end: '2026-02-01T00:00:00Z', question: 'Latest news?' };
        const { formVersion } = services.overviews.form('project', meetings, range);
        return services.overviews.generate('project', meetings, { ...range, formVersion });
    }
    if (!stage.startsWith('jira'))
        return services.summaries.start('demo', { regenerate: true, formVersion: (await services.summaries.form('demo')).formVersion });
    write('summary', { status: 'completed', result: {
        text: '## DEMO-1\n**Jira additions:**\nSaved update', provider: id, model: 'mock',
        prompt: DEFAULT_SUMMARY_PROMPT, transcriptHash: transcriptFingerprint(transcript), createdAt,
    } });
    const baseUrl = 'https://demo.atlassian.net', email = 'demo@example.org';
    jiraConnection(root).save({ baseUrl, email, apiToken: 'fixture' });
    const store = new ScopedStore(root);
    store.write(['plugins', 'screen-ocr', 'jira-' + hash('demo') + '.json'], { issueKeys: ['DEMO-1'] });
    store.write(['plugins', 'jira', 'meeting-issues-' + hash('demo') + '.json'], {
        scope: hash(JSON.stringify([baseUrl, email, ['DEMO-1']])), unavailable: [],
        issues: [{ key: 'DEMO-1', summary: 'Task', status: 'Open', description: 'Original', url: baseUrl + '/browse/DEMO-1' }],
    });
    await services.plugins.setEnabled('jira', true);
    const status = await services.plugins.route('jira', 'issue-updates', 'demo') as { sources: { id: string; publish?: { formVersion: string }[] }[] };
    const formVersion = status.sources.find(source => source.id === 'screen-ocr')?.publish?.[0]?.formVersion;
    assert.ok(formVersion);
    return services.plugins.route('jira', 'publish-issue-update', 'demo', 'POST',
        async () => ({ source: 'screen-ocr', issueKey: 'DEMO-1', formVersion })).catch(() => {});

}

main().catch(error => { console.error(error); process.exit(2); });
