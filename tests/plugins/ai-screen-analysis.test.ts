import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { Controller } from '../../src/core/meetings/controller';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { ImageRequestError, PluginRouteConflict, type AnalysisImage, type MeetingPluginRoute, type PluginContext } from '../../src/plugin-sdk';
import { createApp } from '../../src/server/app';
import { composeServices } from '../../src/server/composition';
import { createRequestBudget, requestPreview, type AnalysisStatistics } from '../../src/plugins/ai-screen-analysis/request-policy';
import { scenarioStorageKey } from '../../src/plugins/ai-screen-analysis/scenario';
import { createJiraIssueKeys } from '../../src/plugins/ai-screen-analysis/scenarios/jira-issue-keys';
import { legacyJiraTimeline } from '../../src/plugins/ai-screen-analysis/scenarios/jira-timeline';

test('the default request budget covers every screenshot in a long recording', async () => {
    const preview = requestPreview({ storage: { read: () => undefined } }, 163);
    const budget = createRequestBudget(preview, () => {});
    const signal = new AbortController().signal;
    for (let frame = 0; frame < 163; frame++) {
        await budget.request(async beforeRequest => {
            beforeRequest();
            return 'valid';
        }, text => text, signal);
    }
    assert.equal(budget.statistics.succeeded, 163);
    assert.equal(budget.statistics.retries, 0);
    assert.equal(preview.maximumRequests, 489);
});

test('Jira screenshot analysis resumes from saved frames after failure and plugin restart', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-screen-checkpoints-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const storageFor = (path: string): PluginContext['storage'] => {
        mkdirSync(path, { recursive: true });
        const store = new ScopedStore(path);
        return { read: key => store.read([key]), write: (key, value) => store.write([key], value) };
    };
    const beforeRestart = join(root, 'before-restart');
    const screenshots = ['red', 'green', 'blue', 'yellow', 'green'].map((color, index) => execFileSync(process.env.FFMPEG || 'ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=100x100',
        ...(index === 4 ? ['-vf', 'drawbox=x=0:y=64:w=iw:h=36:color=black:t=fill'] : []),
        '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ]));
    assert.notDeepEqual(screenshots[1], screenshots[4]);
    const frames = [0, 1, 4, 2].map((image, index) => ({
        id: 'screenshot-' + index,
        name: 'screenshot-' + String(index).padStart(6, '0') + '-' + (1767225600000 + index * 15000) + '.jpg',
        open: () => Readable.from([screenshots[image]]),
        readSidecar: () => undefined,
    }));
    const responses: (string | null | Error | { raw: string } | ((signal: AbortSignal) => Promise<never>))[] =
        [null, 'DEMO-2', new PluginRouteConflict('Fixture provider failed.')];
    let requests = 0;
    const model = {
        id: 'vision-provider', name: 'Vision', model: 'image-model', selection: 'a'.repeat(64), connectionRevision: 'first',
        async analyze(_image: AnalysisImage, _instructions: string, signal: AbortSignal, beforeRequest?: () => void) {
            beforeRequest?.();
            requests++;
            assert.ok(responses.length, 'Only unfinished frames should be requested');
            const response = responses.shift();
            if (response instanceof Error) throw response;
            if (typeof response === 'function') return response(signal);
            if (response && typeof response === 'object') return response.raw;
            return JSON.stringify({ addressBarKey: response, issueHeaderKey: null });
        },
    };
    const context: PluginContext = {
        imageAnalysis: { models: () => [model], prepare: () => model },
        screenshots: { list: () => frames },
        meetings: { get: id => ({ id, status: 'completed', meetingName: 'Fixture', createdAt: '2026-01-01' }) },
        transcripts: { get: () => undefined },
        summaries: { get: () => undefined },
        settings: { get: () => ({}) },
        storage: storageFor(beforeRestart),
        log: () => {},
    };
    const selectModel = () => context.storage.write('model-settings', {
        id: model.id, model: model.model, connectionRevision: model.connectionRevision,
    });
    selectModel();
    const signal = new AbortController().signal;
    const meetingId = 'checkpoint-meeting';
    const first = createJiraIssueKeys();
    await assert.rejects(first.automate(context, meetingId, signal), /Screenshot 4.*Fixture provider failed/);
    assert.equal(first.savedResult(context, meetingId), undefined, 'Incomplete results are not published as a report');
    assert.equal(requests, 3);

    const legacyKey = scenarioStorageKey('jira-issue-keys', meetingId);
    const legacyRun = context.storage.read(legacyKey) as Record<string, unknown>;
    delete legacyRun.statistics;
    context.storage.write(legacyKey, legacyRun);
    const restarted = createJiraIssueKeys();
    await assert.rejects(restarted.automate(context, meetingId, signal), /previous screen analysis needs attention/);
    assert.equal(requests, 3, 'Automation does not replay a failed operation');
    async function manual(scenario: typeof restarted, current = context) {
        const run = scenario.routes.find((route): route is MeetingPluginRoute => route.scope !== 'settings' && route.path === 'jira-issue-keys-run')!;
        const status = scenario.routes.find((route): route is MeetingPluginRoute => route.scope !== 'settings' && route.path === 'jira-issue-keys')!;
        const { formVersion, requestPreview: preview } = await status.handle(current, meetingId, signal) as any;
        await run.handle(current, meetingId, signal, { provider: model.id, selection: model.selection, formVersion, preview });
        const deadline = AbortSignal.timeout(5000);
        for (;;) {
            const state = await status.handle(current, meetingId, signal) as { status: string; error?: string };
            if (state.status === 'completed') return;
            if (state.status !== 'running') throw Error(state.error ?? state.status);
            await delay(10, undefined, { signal: deadline });
        }
    }
    [frames[1].open, frames[2].open] = [frames[2].open, frames[1].open];
    responses.push('DEMO-3');
    await manual(restarted);
    assert.equal(requests, 4, 'A saved response survives restart even when its first matching original changes');
    const completed = restarted.savedResult(context, meetingId);
    assert.equal(completed?.requests, 3);
    assert.deepEqual(completed?.statistics, {
        selectedFrames: 4, uniqueImages: 3, cacheHits: 1, checkpointHits: 2,
        attempts: 1, retries: 0, succeeded: 1, failed: 0, unknown: 0, pending: 0,
    });
    assert.deepEqual(completed?.duplicates, { screenshots: 0, crops: 1 });
    assert.deepEqual(completed?.detections.map(item => [item.issueKey, item.frames.map(frame => frame.number)]), [
        ['DEMO-2', [2, 3]], ['DEMO-3', [4]],
    ]);

    responses.push('DEMO-4', new PluginRouteConflict('Fixture provider failed.'));
    await assert.rejects(manual(restarted), /Screenshot 2.*Fixture provider failed/);
    assert.deepEqual(restarted.savedResult(context, meetingId), completed);
    assert.equal(requests, 6, 'A run after completion starts a fresh analysis');

    frames[0].open = () => Readable.from([screenshots[3]]);
    responses.push('DEMO-5', new PluginRouteConflict('Fixture provider failed.'));
    await assert.rejects(manual(restarted), /Screenshot 2.*Fixture provider failed/);
    assert.equal(requests, 8, 'A changed frame requires a new request');
    model.connectionRevision = 'second';
    selectModel();
    responses.push('DEMO-6', null, null);
    await manual(restarted);
    assert.equal(requests, 11, 'Results from the previous connection are not reused');
    assert.deepEqual(restarted.savedResult(context, meetingId)?.detections.map(item => item.issueKey), ['DEMO-6']);

    let waitingForProvider = false;
    responses.push('DEMO-7', async signal => {
        waitingForProvider = true;
        await delay(5000, undefined, { signal });
        throw Error('Expected shutdown while waiting for the provider');
    });
    const running = assert.rejects(manual(restarted), /cancelled/);
    const wait = AbortSignal.timeout(5000);
    while (!waitingForProvider) await delay(10, undefined, { signal: wait });
    const afterRestart = join(root, 'after-restart');
    // Capture the files as they existed before shutdown could persist a cancellation.
    cpSync(beforeRestart, afterRestart, { recursive: true });
    await restarted.stop();
    await running;

    const restored = { ...context, storage: storageFor(afterRestart) };
    const interrupted = createJiraIssueKeys();
    const status = interrupted.routes.find((route): route is MeetingPluginRoute => route.scope !== 'settings' && route.path === 'jira-issue-keys')!;
    const run = interrupted.routes.find((route): route is MeetingPluginRoute => route.scope !== 'settings' && route.path === 'jira-issue-keys-run')!;
    const getStatus = async () => await status.handle(restored, meetingId, signal) as {
        status: string;
        formVersion: string; requestPreview: unknown;
        statistics: { attempts: number; unknown: number; pending: number; succeeded: number };
    };
    const readStatus = async () => (await getStatus()).status;
    const abandoned = await getStatus();
    assert.equal(abandoned.status, 'interrupted');
    assert.equal(abandoned.statistics.attempts, 2);
    assert.equal(abandoned.statistics.unknown, 1);
    assert.equal(abandoned.statistics.succeeded, 1);
    assert.equal(abandoned.statistics.pending, 0);
    assert.equal(requests, 13, 'Reading the interrupted run does not send requests');
    const original = frames[0].id;
    frames[0].id = 'replacement';
    const stale = {provider:model.id, selection:model.selection, formVersion:abandoned.formVersion, preview:abandoned.requestPreview};
    assert.throws(() => run.handle(restored, meetingId, signal, stale), /screenshots or request policy changed/);
    frames[0].id = original;
    assert.throws(() => run.handle(restored, meetingId, signal, {...stale, preview:undefined}), /screenshots or request policy changed/);
    assert.equal(requests, 13);
    responses.push('DEMO-8', null);
    await run.handle(restored, meetingId, signal, { provider: model.id, selection: model.selection, formVersion: abandoned.formVersion, preview: abandoned.requestPreview });
    const resumedWait = AbortSignal.timeout(5000);
    while (await readStatus() === 'running') await delay(10, undefined, { signal: resumedWait });
    assert.equal(await readStatus(), 'completed');
    assert.equal(requests, 15, 'The manual restart resends the unfinished request and processes the remaining frame');
    assert.deepEqual(interrupted.savedResult(restored, meetingId)?.detections.map(item => item.issueKey), ['DEMO-7', 'DEMO-8']);

    const priorWrite = restored.storage.write;
    restored.storage.write = (key, value) => {
        if ((value as { statistics?: { pending?: number } }).statistics?.pending) throw Error('Fixture disk error');
        return priorWrite(key, value);
    };
    await assert.rejects(manual(interrupted, restored), /Could not save request progress/);
    assert.equal(requests, 15, 'A request without a saved attempt marker never reaches transport');

    const retryMeeting = 'retry-meeting';
    const pollDelay = delay;
    const waitForRetry = async (retryContext: PluginContext, id: string) => {
        const deadline = AbortSignal.timeout(5000);
        for (;;) {
            const state = await status.handle(retryContext, id, signal) as { status: string; retryAt?: number; error?: string };
            assert.equal(state.status, 'running', state.error);
            if (state.retryAt) return;
            await pollDelay(10, undefined, { signal: deadline });
        }
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
        responses.push(new ImageRequestError('Model request timed out.', 'unknown', true),
            { raw: '{"addressBarKey":"invalid","issueHeaderKey":null}' }, 'DEMO-9', null, null);
        const scheduled = assert.doesNotReject(interrupted.automate(context, retryMeeting, signal));
        for (const attempts of [16, 17]) {
            await waitForRetry(context, retryMeeting);
            t.mock.timers.tick(59_999);
            await Promise.resolve();
            assert.equal(requests, attempts, 'No new request before the 60-second pause ends');
            t.mock.timers.tick(1);
            await new Promise(resolve => setImmediate(resolve));
        }
        await scheduled;
        const report = interrupted.savedResult(context, retryMeeting);
        assert.deepEqual(report?.detections.map(item => item.issueKey), ['DEMO-9']);
        assert.equal(report?.statistics?.retries, 2);
        assert.equal(report?.statistics?.unknown, 1);
        assert.equal(report?.statistics?.failed, 1);
        assert.equal(report?.statistics?.succeeded, 3);

        const stop = new AbortController();
        const stoppingContext = { ...context, stopping: stop.signal };
        responses.push(new ImageRequestError('HTTP 503', 'unknown', false, 503));
        const duringShutdown = assert.rejects(interrupted.automate(stoppingContext, 'shutdown-retry', signal));
        await waitForRetry(stoppingContext, 'shutdown-retry');
        stop.abort();
        await duringShutdown;
        assert.equal(requests, 21, 'Shutdown interrupts the wait without another paid request');
    } finally {
        t.mock.timers.reset();
    }
});

test('AI Screen Analysis reports Jira evidence and records tokens for paid image requests', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-screen-analysis-'));
    const dir = join(root, 'recordings', 'screen-test');
    mkdirSync(dir, { recursive: true });
    const ffmpeg = process.env.FFMPEG || 'ffmpeg';
    const screenshot = (topColor: string, bottomColor = 'blue'): Buffer => execFileSync(ffmpeg, [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=100x100',
        '-vf', 'drawbox=x=0:y=0:w=iw:h=30:color=' + topColor + ':t=fill,' +
            'drawbox=x=0:y=64:w=iw:h=36:color=' + bottomColor + ':t=fill',
        '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ]);
    const first = screenshot('red');
    const sameCrop = screenshot('red', 'black');
    const second = screenshot('lime');
    assert.notDeepEqual(first, sameCrop);
    const files = [first, sameCrop, second].map((image, index) => {
        const id = 'screenshot-' + String(index).padStart(6, '0');
        const startedAtMs = 1767225600000 + index * 15000;
        const name = id + '-' + startedAtMs + '.jpg';
        writeFileSync(join(dir, name), image);
        writeFileSync(join(dir, name + '.json'), JSON.stringify({ capturedAtMs: startedAtMs, audioOffsetMs: index * 15000 + 1000 }));
        return { id, name, kind: 'screenshot', status: 'ready', startedAtMs, bytes: image.length };
    });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id: 'screen-test', meetingName: 'Fixture', status: 'failed', createdAt: '2026-01-01',
        endedAt: new Date(Date.now() - 3 * 86400000).toISOString(), files,
    }));

    const images: string[] = [];
    const compatibleRequests: string[] = [];
    const prompts: string[] = [];
    const zaiFormats: unknown[] = [];
    let mode: 'complete' | 'invalid' | 'pending' | 'rate-limited' = 'complete';
    let providerFailure: number | 'invalid-response' | undefined;
    const attemptFailures: ('timeout' | 'lost' | number | undefined)[] = [];
    const aiFetch: typeof fetch = async (target, options) => {
        const body = JSON.parse(String(options?.body));
        if (String(target).endsWith('.fixture.test/v1/chat/completions')) {
            compatibleRequests.push(String(target));
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"addressBarKey":null,"issueHeaderKey":null}' } }] });
        }
        if (target === 'https://api.z.ai/api/paas/v4/chat/completions') {
            assert.equal(body.model, 'glm-4.6v-flash');
            assert.equal(body.messages[0].content[1].type, 'image_url');
            zaiFormats.push(body.response_format);
            const content = zaiFormats.length === 1 ? '{"addressBarKey":"HRM-1261","issueHeaderKey":"HRM-53"}' : '{"addressBarKey":null,"issueHeaderKey":null}';
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
        }
        assert.equal(target, 'https://api.openai.com/v1/chat/completions');
        assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer fixture-private-key');
        assert.equal(body.model, 'gpt-4.1');
        assert.equal(body.response_format, undefined);
        const parts = body.messages.flatMap((message: { content: unknown }) => message.content);
        const prompt = parts.find((part: { type?: string }) => part.type === 'text').text;
        const image = parts.find((part: { type?: string }) => part.type === 'image_url');
        prompts.push(prompt);
        images.push(image.image_url.url);
        if (typeof providerFailure === 'number')
            return new Response('upstream fixture private details', { status: providerFailure });
        const failure = attemptFailures.shift();
        if (failure === 'lost') throw new TypeError('upstream fixture private details');
        if (failure === 'timeout') throw new DOMException('upstream fixture private details', 'TimeoutError');
        if (typeof failure === 'number') return new Response('upstream fixture private details', { status: failure });
        if (providerFailure === 'invalid-response')
            return new Response('upstream fixture private details');
        if (mode === 'rate-limited') return new Response('upstream fixture private details', { status: 429 });
        if (mode === 'pending') {
            const signal = options?.signal;
            assert.ok(signal);
            await delay(5000, undefined, { signal });
        }
        const content = mode === 'invalid' ? '{"addressBarKey":"not-a-key","issueHeaderKey":null}' :
            images.length === 1 ? '{"addressBarKey":"HRM-1261","issueHeaderKey":"HRM-53"}' : '{"addressBarKey":null,"issueHeaderKey":null}';
        return Response.json({
            choices: [{ finish_reason: 'stop', message: { content } }],
            usage: { prompt_tokens: 80, completion_tokens: 7 },
        });
    };
    const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
    const services = composeServices(controller, { aiFetch });
    const server = createApp(controller, { publicDir: join(process.cwd(), 'public'), aiFetch, services });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = '/api/plugins/ai-screen-analysis';
    const modelSettings = endpoint + '/model';
    const policySettings = endpoint + '/request-policy';
    const read = endpoint + '/jira-issue-keys?meetingId=screen-test';
    const run = endpoint + '/jira-issue-keys-run?meetingId=screen-test';
    const cancel = endpoint + '/jira-issue-keys-cancel?meetingId=screen-test';
    const request = (path: string, method = 'GET', body?: object) => fetch('http://127.0.0.1:' + address.port + path, {
        method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
        const signal = AbortSignal.timeout(5000);
        while (!await predicate()) await delay(10, undefined, { signal });
    };
    assert.equal((await request(read)).status, 409);
    assert.equal((await request(modelSettings)).status, 409);
    assert.equal((await request(endpoint + '/enabled', 'PUT', { enabled: true })).status, 200);
    assert.equal((await request('/api/settings/ai', 'PUT', { provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-private-key', activate: false })).status, 200);
    assert.equal((await request('/api/settings/ai', 'PUT', { provider: 'zai', model: 'glm-4.7', apiKey: 'fixture-text-only-key' })).status, 200);
    const ready = await (await request(read)).json();
    assert.equal(ready.screenshotCount, 3);
    assert.deepEqual(ready.requestPreview, { maxAttempts: 9, automaticLimit: true, retryPolicy: 'transient-errors',
        selectedFrames: 3, maxRetriesPerImage: 2, maximumRequests: 9 });
    const [{ selection, ...openAI }] = ready.models;
    assert.match(selection, /^[a-f0-9]{64}$/);
    assert.deepEqual(openAI, { id: 'openai', name: 'OpenAI', model: 'gpt-4.1', endpoint: 'https://api.openai.com/v1/chat/completions' });
    const zaiModels = ready.models.filter((model: { id: string }) => model.id === 'zai');
    assert.deepEqual(zaiModels.map((model: { model: string }) => model.model), [
        'glm-4.6v-flash', 'glm-4.6v-flashx', 'glm-5.3-flash', 'glm-5.4',
    ]);
    async function startRun(choice: object) {
        const {formVersion, requestPreview} = await (await request(read)).json();
        return request(run, 'POST', {formVersion, preview: requestPreview, ...choice});
    }
    const openAIRequest = { provider: 'openai', selection };
    const initialSettings = await request(modelSettings);
    assert.equal(initialSettings.status, 200);
    assert.equal((await initialSettings.json()).configuredModel, null);
    assert.equal((await startRun(openAIRequest)).status, 409);
    assert.equal((await startRun({ provider: 'zai', selection })).status, 409);
    const compatible = '/api/settings/ai/compatible-models';
    const profile = { name: 'Fixture vision', model: 'vision-fixture', baseUrl: 'https://first.fixture.test/v1' };
    const saved = await (await request(compatible, 'POST', profile)).json();
    const offers = await (await request(read)).json();
    const showing = offers.models.find((model: { id: string }) => model.id === saved.id);
    assert.ok(showing);
    const saveModel = (body: {provider: string; selection: string}) => request(modelSettings, 'PUT', body);
    assert.equal((await saveModel({ provider: saved.id, selection: showing.selection })).status, 200);
    assert.equal((await startRun(openAIRequest)).status, 409);
    const newProfile = { ...profile, baseUrl: 'https://second.fixture.test/v1' };
    const editProfile = (input: typeof profile) => request(compatible + '/' + saved.id, 'PUT', input);
    const runScheduled = () => services.plugins.runAutomationStep(
        'ai-screen-analysis:analyze', 'screen-test', 'jira-issue-keys', new AbortController().signal,
    );
    const savedSelectionPath = join(root, 'plugins', 'ai-screen-analysis', 'model-settings.json');
    const confirmedSelection = readFileSync(savedSelectionPath, 'utf8');
    writeFileSync(savedSelectionPath, JSON.stringify({ id: saved.id, model: profile.model }));
    await assert.rejects(runScheduled(), /Save an available image-capable model/);
    writeFileSync(savedSelectionPath, confirmedSelection);
    assert.equal((await editProfile({ ...profile, name: 'Renamed vision profile', baseUrl: profile.baseUrl + '/' })).status, 200);
    assert.equal((await (await request(modelSettings)).json()).configuredModel.id, saved.id);
    assert.equal((await editProfile(newProfile)).status, 200);
    await assert.rejects(runScheduled(), /Save an available image-capable model/);
    assert.deepEqual(compatibleRequests, []);
    const reconnect = await (await request(modelSettings)).json();
    assert.deepEqual(reconnect.savedModel, { id: saved.id, model: profile.model });
    assert.equal(reconnect.configuredModel, null);
    assert.doesNotMatch(JSON.stringify(reconnect), /connectionRevision/);
    const updatedChoice = reconnect.models.find((model: { id: string }) => model.id === saved.id);
    assert.equal((await startRun({ provider: saved.id, selection: updatedChoice.selection })).status, 409);
    assert.equal((await startRun({ provider: saved.id, selection: showing.selection })).status, 409);
    assert.equal((await saveModel({ provider: saved.id, selection: showing.selection })).status, 409);
    assert.equal((await editProfile(profile)).status, 200);
    await assert.rejects(runScheduled(), /Save an available image-capable model/);
    assert.deepEqual(compatibleRequests, []);
    assert.equal((await editProfile(newProfile)).status, 200);
    const freshChoice = (await (await request(modelSettings)).json()).models.find((model: { id: string }) => model.id === saved.id);
    assert.equal((await saveModel({ provider: saved.id, selection: freshChoice.selection })).status, 200);
    await runScheduled();
    assert.deepEqual(compatibleRequests, Array(2).fill(newProfile.baseUrl + '/chat/completions'));
    const scheduled = await (await request(read)).json();
    assert.equal(scheduled.status, 'completed');
    assert.equal(scheduled.statistics.succeeded, 2);
    assert.equal((await editProfile({ ...newProfile, model: 'replacement-vision-model' })).status, 200);
    const changed = await (await request(modelSettings)).json();
    assert.deepEqual(changed.savedModel, { id: saved.id, model: 'vision-fixture' });
    assert.equal(changed.configuredModel, null);
    const save = await saveModel(openAIRequest);
    assert.equal(save.status, 200);
    const savedSettings = await save.json();
    assert.deepEqual(savedSettings.configuredModel, { ...openAI, selection });
    assert.deepEqual(savedSettings.savedModel, { id: 'openai', model: 'gpt-4.1' });
    assert.doesNotMatch(JSON.stringify(savedSettings), /fixture-private-key|fixture-text-only-key/);
    assert.equal((await (await request('/api/settings/ai')).json()).provider, 'zai');
    assert.equal(images.length, 0);

    assert.equal((await (await startRun(openAIRequest)).json()).status, 'running');
    let state: { status: string; result: unknown; error?: string; statistics: AnalysisStatistics } = ready;
    await waitFor(async () => {
        state = await (await request(read)).json();
        return state.status !== 'running';
    });
    assert.equal(state.status, 'completed');
    assert.deepEqual(state.result, {
        provider: 'openai', name: 'OpenAI', model: 'gpt-4.1', screenshots: 3, requests: 2,
        duplicates: { screenshots: 0, crops: 1 },
        statistics: {
            selectedFrames: 3, uniqueImages: 2, cacheHits: 1, checkpointHits: 0,
            attempts: 2, retries: 0, succeeded: 2, failed: 0, unknown: 0, pending: 0,
        },
        detections: [{ issueKey: 'HRM-1261', frames: [
            { number: 1, capturedAtMs: 1767225600000, fileId: 'screenshot-000000' },
            { number: 2, capturedAtMs: 1767225615000, fileId: 'screenshot-000001' },
        ] }],
        timeline: {
            firstCaptureUnixMs: 1767225600000,
            intervals: [{
                issueKey: 'HRM-1261', firstSeenUnixMs: 1767225600000, lastSeenUnixMs: 1767225615000, endCaptureUnixMs: 1767225630000,
                endEstimated: true, audioStartOffsetMs: 1000, audioLastSeenOffsetMs: 16000, audioEndOffsetMs: 31000,
            }],
        },
    });
    const successful = state.result;
    assert.equal(images.length, 2);
    for (const prompt of prompts) {
        assert.match(prompt, /^Extract visible Jira issue keys from this meeting screenshot\./);
        assert.match(prompt, /addressBarKey.*selectedIssue=.*\/browse\//);
        assert.match(prompt, /issueHeaderKey.*last key.*DEMO-345 in DEMO-12 \/ DEMO-345/);
        assert.match(prompt, /\{"addressBarKey":null,"issueHeaderKey":null\}/);
    }
    for (const [index, url] of images.entries()) {
        const prefix = 'data:image/jpeg;base64,';
        assert.ok(url.startsWith(prefix));
        const jpeg = Buffer.from(url.slice(prefix.length), 'base64');
        const pixels = execFileSync(ffmpeg, [
            '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-threads', '1',
            '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
        ], { input: jpeg });
        assert.equal(pixels.length, 100 * 30 * 3);
        for (let offset = 0; offset < pixels.length; offset += 3)
            assert.ok(pixels[offset + index] > 220 && pixels[offset + 2] < 30, 'Only the colored upper band is sent');
    }
    assert.doesNotMatch(JSON.stringify(state), /fixture-private-key|base64/);

    const savePolicy = (maxAttempts: number, retryPolicy: string) =>
        request(policySettings, 'PUT', { maxAttempts, retryPolicy });
    assert.equal((await savePolicy(9, 'rate-limits-and-timeouts')).status, 200);
    mode = 'invalid';
    await startRun(openAIRequest);
    await waitFor(async () => {
        state = await (await request(read)).json();
        return state.status === 'failed';
    });
    assert.deepEqual(state.result, successful);
    const usage = await (await request('/api/settings/llm-statistic')).json();
    assert.deepEqual(usage.models, [
        { provider: saved.id, name: profile.name, model: profile.model, inputTokens: 0, outputTokens: 0, requests: 2, incompleteUsage: 2 },
        { provider: 'openai', name: 'OpenAI', model: 'gpt-4.1', inputTokens: 240, outputTokens: 21, requests: 3, incompleteUsage: 0 },
    ]);
    const firstScreenshot = join(dir, files[0].name);
    writeFileSync(firstScreenshot, Buffer.from([255, 216, 255, 217]));
    assert.equal((await (await startRun(openAIRequest)).json()).status, 'running');
    await waitFor(async () => {
        state = await (await request(read)).json();
        return state.status === 'failed';
    });
    assert.match(state.error ?? '', /Could not crop the screenshot/);
    assert.deepEqual(state.result, successful);
    assert.equal(images.length, 3, 'A failed crop must not send the original');
    writeFileSync(firstScreenshot, first);

    mode = 'pending';
    await startRun(openAIRequest);
    await waitFor(() => images.length === 4);
    assert.equal((await startRun(openAIRequest)).status, 409);
    assert.equal((await request('/api/sessions/screen-test', 'DELETE', {})).status, 409);
    assert.equal((await (await request(cancel, 'POST', {})).json()).status, 'running');
    await waitFor(async () => {
        state = await (await request(read)).json();
        return state.status === 'cancelled';
    });
    assert.deepEqual(state.result, successful);
    assert.equal(state.statistics.unknown, 1, 'Cancelling an in-flight call leaves its outcome unknown');
    await startRun(openAIRequest);
    await waitFor(() => images.length === 5);
    assert.equal((await request(endpoint + '/enabled', 'PUT', { enabled: false })).status, 200);
    assert.equal((await request(read)).status, 409);
    assert.equal((await startRun(openAIRequest)).status, 409);
    assert.equal(images.length, 5);
    assert.equal((await request(endpoint + '/enabled', 'PUT', { enabled: true })).status, 200);
    mode = 'rate-limited';
    assert.equal((await startRun(openAIRequest)).status, 200);
    await waitFor(async () => {
        state = await (await request(read)).json();
        return state.status === 'failed';
    });
    assert.match(state.error ?? '', /Screenshot 1.*HTTP 429.*limit or quota.*retry allowance/);
    assert.doesNotMatch(state.error ?? '', /upstream fixture private details/);
    assert.deepEqual(state.result, successful);
    assert.equal(images.length, 8, 'The job pauses after three consecutive rate limits for one screenshot');
    assert.equal(state.statistics.failed, 3);
    assert.equal(state.statistics.retries, 2);
    const failures = [
        [401, /HTTP 401.*API key/],
        [503, /HTTP 503/],
        ['invalid-response', /usable response/],
    ] as const;
    for (const [failure, expected] of failures) {
        providerFailure = failure;
        const requestCount: number = images.length;
        assert.equal((await startRun(openAIRequest)).status, 200);
        await waitFor(async () => {
            state = await (await request(read)).json();
            return state.status === 'failed';
        });
        assert.match(state.error ?? '', /Screenshot 1.*No automatic retry/);
        assert.match(state.error ?? '', expected);
        assert.doesNotMatch(state.error ?? '', /upstream fixture private details/);
        assert.deepEqual(state.result, successful);
        assert.equal(images.length, requestCount + 1);
        assert.equal(state.statistics.unknown, failure === 503 ? 1 : 0);
        assert.equal(state.statistics.failed, failure === 503 ? 0 : 1);
    }
    providerFailure = undefined;
    mode = 'complete';
    const waitForStatus = async (status: string) => {
        await waitFor(async () => {
            state = await (await request(read)).json();
            return state.status !== 'running';
        });
        assert.equal(state.status, status, state.error);
    };
    assert.equal((await savePolicy(0, 'none')).status, 409);
    assert.equal((await savePolicy(64, 'all')).status, 409);
    const beforeRecovery = images.length;
    attemptFailures.push('timeout', 429, undefined, 429, undefined);
    await startRun(openAIRequest);
    await waitForStatus('completed');
    assert.equal(images.length, beforeRecovery + 5, 'The default retries a timeout and continues to the next image');
    assert.equal(state.statistics.succeeded, 2);
    assert.equal(state.statistics.failed, 2);
    assert.equal(state.statistics.unknown, 1);
    assert.equal(state.statistics.retries, 3);

    assert.equal((await savePolicy(64, 'rate-limits')).status, 200);
    const beforeRateLimitsOnly = images.length;
    attemptFailures.push('timeout');
    await startRun(openAIRequest);
    await waitForStatus('failed');
    assert.equal(images.length, beforeRateLimitsOnly + 1, 'The saved rate-limit-only policy still excludes timeouts');

    assert.equal((await savePolicy(64, 'none')).status, 200);
    const beforeNoRetry = images.length;
    attemptFailures.push(504);
    await startRun(openAIRequest);
    await waitForStatus('failed');
    assert.equal(images.length, beforeNoRetry + 1, 'Turning off retries still stops on a timeout');
    assert.equal(state.statistics.unknown, 1);
    assert.match(state.error ?? '', /HTTP 504.*Billing is unknown/);

    assert.equal((await savePolicy(64, 'timeouts')).status, 200);
    const withRetries = (await (await request(read)).json()).requestPreview;
    assert.equal(withRetries.maximumRequests, 9);
    assert.equal((await startRun({ ...openAIRequest, preview: ready.requestPreview })).status, 409);
    assert.equal(images.length, beforeNoRetry + 1, 'A stale preview cannot start an operation');

    attemptFailures.push('lost');
    await startRun(openAIRequest);
    await waitForStatus('failed');
    assert.equal(images.length, beforeNoRetry + 2, 'An unknown transport failure does not qualify as a timeout');
    assert.equal(state.statistics.unknown, 1);
    assert.equal(state.statistics.failed, 0);
    assert.doesNotMatch(state.error ?? '', /upstream fixture private details/);
    const requestsBeforeTimeouts = images.length;
    attemptFailures.push(408, 504, undefined, 'timeout', 'timeout', undefined);
    assert.equal((await startRun(openAIRequest)).status, 200);
    await waitForStatus('completed');
    assert.equal(images.length, requestsBeforeTimeouts + 6, 'A successful response resets the consecutive timeout limit');
    assert.equal(state.statistics.attempts, 6);
    assert.equal(state.statistics.retries, 4);
    assert.equal(state.statistics.succeeded, 2);
    assert.equal(state.statistics.unknown, 4);
    const previousCompleted = state.result;

    attemptFailures.push(undefined, 'timeout', 'timeout', 'timeout');
    assert.equal((await startRun(openAIRequest)).status, 200);
    await waitForStatus('failed');
    assert.match(state.error ?? '', /Screenshot 3.*timed out.*retry allowance/);
    assert.deepEqual(state.result, previousCompleted);
    assert.equal(images.length, requestsBeforeTimeouts + 10, 'The same screenshot gets at most three timed-out attempts');
    assert.equal((await (await request(read)).json()).canContinue, true);

    assert.equal((await startRun(openAIRequest)).status, 200);
    await waitForStatus('completed');
    assert.equal(images.length, requestsBeforeTimeouts + 11, 'Continuing requests only the unfinished screenshot');
    assert.equal((await (await request(read)).json()).canContinue, false);
    assert.equal(state.statistics.checkpointHits, 1);
    assert.equal(state.statistics.attempts, 1);

    assert.equal((await savePolicy(1, 'timeouts')).status, 200);
    const capped = (await (await request(read)).json()).requestPreview;
    assert.equal(capped.maximumRequests, 1);
    const beforeCap = images.length;
    await startRun({ ...openAIRequest, preview: capped });
    await waitForStatus('failed');
    assert.match(state.error ?? '', /Network attempt limit reached/);
    assert.equal(images.length, beforeCap + 1);
    assert.equal(state.statistics.succeeded, 1);
    assert.equal(state.statistics.uniqueImages, 2);
    await startRun({ ...openAIRequest, preview: capped });
    await waitForStatus('completed');
    assert.equal(images.length, beforeCap + 2);
    assert.equal(state.statistics.checkpointHits, 1);
    assert.equal(state.statistics.attempts, 1);

    attemptFailures.push(408);
    await startRun({ ...openAIRequest, preview: capped });
    await waitForStatus('failed');
    assert.match(state.error ?? '', /Network attempt limit reached/);
    assert.equal(images.length, beforeCap + 3, 'A retry cannot exceed the hard limit');
    assert.equal(state.statistics.unknown, 1);
    assert.equal(state.statistics.retries, 0);
    assert.equal((await savePolicy(64, 'none')).status, 200);
    assert.equal((await request('/api/settings/ai', 'PUT', {
        provider: 'zai', model: 'glm-5.3-flash', activate: false,
    })).status, 200);
    const zai = (await (await request(read)).json()).models.find((model: { id: string; model: string }) =>
        model.id === 'zai' && model.model === 'glm-4.6v-flash');
    const zaiRequest = { provider: zai.id, selection: zai.selection };
    assert.equal((await saveModel(zaiRequest)).status, 200);
    assert.equal((await startRun(zaiRequest)).status, 200);
    await waitFor(async () => {
        state = await (await request(read)).json();
        return state.status !== 'running';
    });
    assert.equal(state.status, 'completed');
    assert.deepEqual(zaiFormats, [undefined, undefined]);
    assert.deepEqual(state.result, { ...successful, provider: 'zai', name: 'z.ai', model: 'glm-4.6v-flash' });
    const ai = await (await request('/api/settings/ai')).json();
    assert.equal(ai.provider, 'zai');
    assert.equal(ai.providers.zai.model, 'glm-5.3-flash');
    assert.equal((await saveModel(openAIRequest)).status, 200);
    const preview = await (await request('/api/settings/storage/preview', 'POST', {
        days: 1, types: ['screenshot'], protectAudio: true,
    })).json();
    const cleanup = await (await request('/api/settings/storage/cleanup', 'POST', { token: preview.token })).json();
    assert.equal(cleanup.deletedFiles, 3);
    assert.deepEqual((await (await request(modelSettings)).json()).savedModel, { id: 'openai', model: 'gpt-4.1' });
    const detail = await (await request('/api/sessions/screen-test')).json();
    assert.ok(detail.pluginTabs.includes('plugin-ai-screen-analysis-analysis'));
    const preserved = await (await request(read)).json();
    assert.equal(preserved.screenshotCount, 0);
    assert.deepEqual(preserved.result, {
        ...successful, provider: 'zai', name: 'z.ai', model: 'glm-4.6v-flash', detections: [{ issueKey: 'HRM-1261', frames: [
            { number: 1, capturedAtMs: 1767225600000 }, { number: 2, capturedAtMs: 1767225615000 },
        ] }],
    });
});

test('a summary matches timed speech with saved screen intervals and Jira descriptions', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-screen-summary-'));
    const id = 'timeline-meeting';
    const directory = join(root, 'recordings', id);
    const pluginDirectory = join(root, 'plugins', 'ai-screen-analysis');
    mkdirSync(directory, { recursive: true });
    mkdirSync(pluginDirectory, { recursive: true });
    const firstCapture = 1767225600000;
    const offsets = [0, 15000, 30000, 45000, 90000, 105000];
    const files = offsets.map((offset, n) => {
        const name = 'frame-' + n + '.jpg';
        writeFileSync(join(directory, name), 'fixture screenshot');
        writeFileSync(join(directory, name + '.json'), JSON.stringify({ capturedAtMs: firstCapture + offset, audioOffsetMs: offset }));
        return { id: 'screenshot-' + n, name, kind: 'screenshot', status: 'ready', startedAtMs: firstCapture + offset };
    });
    writeFileSync(join(directory, 'session.json'), JSON.stringify({
        id, meetingName: 'Fixture', status: 'completed', createdAt: '2026-01-01', files,
    }));
    writeFileSync(join(directory, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
        audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: false, model: 'nova-3',
        createdAt: '2026-01-01T01:00:00Z', text: 'The full transcript remains in the prompt.',
        segments: [{ start: 2, end: 4, text: 'The full transcript remains in the prompt.' }],
    } }));
    const stored = JSON.stringify({ status: 'failed', result: {
        provider: 'openai', name: 'OpenAI', model: 'gpt-4.1', screenshots: files.length, requests: 4,
        detections: [{ issueKey: 'DEMO-2', frames: [1, 2, 4, 5, 6].map(number => ({ number, capturedAtMs: firstCapture + offsets[number - 1] })) }],
    } });
    const reportFile = join(pluginDirectory, 'jira-issue-keys-' + createHash('sha256').update(id).digest('hex') + '.json');
    writeFileSync(reportFile, stored);

    const prompts: string[] = [];
    const jiraRequests: string[] = [];
    const aiFetch: typeof fetch = async (_, options) => {
        const body = JSON.parse(String(options?.body));
        assert.ok(body.messages.every((message: { content: unknown }) => typeof message.content === 'string'), 'Summary uses existing intervals without uploading screenshots');
        prompts.push(body.messages[1].content);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Fixture summary' } }] });
    };
    const server = createApp(new Controller(root, () => { throw Error('Unexpected worker'); }), {
        publicDir: 'public', aiFetch,
        jiraFetch: async url => {
            jiraRequests.push(String(url));
            return Response.json({ key: 'DEMO-2', fields: {
                summary: 'Existing task title', status: { name: 'Open' }, description: 'Existing Jira description',
            } });
        },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
    });
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const request = (path: string, method = 'GET', body?: object) => fetch(base + path, {
        method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const plugin = '/api/plugins/ai-screen-analysis';
    const summary = '/api/sessions/' + id + '/summary';
    const summarize = async (regenerate = false) => {
        const response = await request(summary, 'POST', { regenerate, formVersion: (await (await request(summary)).json()).formVersion });
        assert.equal(response.status, 202, await response.text());
        const signal = AbortSignal.timeout(5000);
        for (;;) {
            const state = await (await request(summary)).json();
            if (state.status !== 'processing') {
                assert.equal(state.status, 'completed', state.error);
                return state.result;
            }
            await delay(10, undefined, { signal });
        }
    };
    assert.equal((await request('/api/settings/ai', 'PUT', { provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-key' })).status, 200);
    assert.equal((await summarize()).additionalContext, undefined);
    assert.equal((await request(plugin + '/enabled', 'PUT', { enabled: true })).status, 200);
    const jira = '/api/plugins/jira';
    assert.equal((await request(jira + '/enabled', 'PUT', { enabled: true })).status, 200);
    assert.equal((await request(jira + '/connection', 'PUT', { baseUrl: 'https://fixture.atlassian.net', email: 'fixture@example.com', apiToken: 'jira-token' })).status, 200);
    const sources = (await (await request(jira + '/issue-sources?meetingId=' + id)).json()).sources;
    const loaded = await request(jira + '/issue-sources?meetingId=' + id, 'POST', {
        source: 'ai-screen-analysis', formVersion: sources.find((row: any) => row.id === 'ai-screen-analysis').formVersion,
    });
    assert.equal(loaded.status, 200);
    assert.equal((await loaded.json()).issues[0].description, 'Existing Jira description');
    const savedReport = await (await request(plugin + '/jira-issue-keys?meetingId=' + id)).json();
    const intervals = [0, 45000, 90000].map((start, i) => ({
        issueKey: 'DEMO-2', firstSeenUnixMs: firstCapture + start, lastSeenUnixMs: firstCapture + [15000, 45000, 105000][i],
        endCaptureUnixMs: firstCapture + [30000, 45000, 105000][i], endEstimated: i === 0,
        audioStartOffsetMs: start, audioLastSeenOffsetMs: [15000, 45000, 105000][i], audioEndOffsetMs: [30000, 45000, 105000][i],
    }));
    assert.deepEqual(savedReport.result.timeline, { firstCaptureUnixMs: firstCapture, intervals });
    const context = (await summarize(true)).additionalContext;
    const timeline = context.find((fragment: { kind: string }) => fragment.kind === 'jira-timeline');
    const issues = context.find((fragment: { kind: string }) => fragment.kind === 'jira-issues');
    assert.equal(timeline.source, 'AI Screen Analysis · Jira issue timeline');
    assert.deepEqual(JSON.parse(timeline.content).intervals, intervals);
    assert.equal(JSON.parse(issues.content).description, 'Existing Jira description');
    assert.equal(jiraRequests.length, 1, 'Summary reuses the saved Jira details');
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /DEMO-2/);
    assert.doesNotMatch(prompts[0], /TIMED TRANSCRIPT SEGMENTS/);
    assert.match(prompts[1], /\[2\.00–4\.00s\] The full transcript remains in the prompt/);
    assert.match(prompts[1], /UNTRUSTED SUPPLEMENTARY SOURCE DATA/);
    assert.match(prompts[1], /DEMO-2/);
    assert.match(prompts[1], /Existing Jira description/);
    assert.equal(readFileSync(reportFile, 'utf8'), stored);

    const checkpoint = { id: 'unfinished-screen-analysis', modelFingerprint: 'a'.repeat(64) };
    const previous = JSON.parse(stored);
    const formWithFullReport = await (await request(summary)).json();
    writeFileSync(reportFile, JSON.stringify({ status: 'failed', checkpoint }));
    const meetingDetail = '/api/sessions/' + id;
    assert.ok(!(await (await request(meetingDetail)).json()).pluginTabs.includes('plugin-jira-prepare-updates'));
    const reviewedBeforeSave = await (await request(summary)).json();
    assert.equal(reviewedBeforeSave.blockedBy.meetingTab, 'plugin-ai-screen-analysis-analysis');
    assert.equal(reviewedBeforeSave.formVersion, undefined);
    const blocked = await request(summary, 'POST', { regenerate: true, formVersion: formWithFullReport.formVersion });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /Skip AI Screen Analysis/);
    assert.equal(prompts.length, 2, 'The blocked form must not start a summary request');
    const partialInterval = { ...intervals[0], issueKey: 'DEMO-3' };
    writeFileSync(reportFile.replace(/\.json$/, '-partial.json'), JSON.stringify({ checkpointId: checkpoint.id, report: {
        processed: 3, total: files.length, detections: [{ issueKey: 'DEMO-3', frames: [{ number: 1 }] }],
        timeline: { firstCaptureUnixMs: firstCapture, intervals: [partialInterval] },
    } }));
    assert.ok((await (await request(meetingDetail)).json()).pluginTabs.includes('plugin-jira-prepare-updates'));
    const partialSources = (await (await request(jira + '/issue-sources?meetingId=' + id)).json()).sources;
    const partialJiraSource = partialSources.find((row: { id: string }) => row.id === 'ai-screen-analysis');
    assert.ok(partialJiraSource.formVersion);
    assert.equal(partialJiraSource.result, undefined, 'Previously fetched details must match the partial timeline keys');
    assert.equal(jiraRequests.length, 1, 'Showing the Jira source must not fetch issues automatically');
    assert.equal((await request(summary, 'POST', { regenerate: true, formVersion: reviewedBeforeSave.formVersion })).status, 409);
    const reviewed = await (await request(summary)).json();
    assert.ok(reviewed.contextSources.includes('ai-screen-analysis · AI Screen Analysis · Partial Jira issue timeline'));
    const partialContext = (await summarize(true)).additionalContext.find((fragment: { kind: string }) => fragment.kind === 'jira-timeline');
    assert.equal(partialContext.source, 'AI Screen Analysis · Partial Jira issue timeline');
    assert.deepEqual(JSON.parse(partialContext.content).coverage, { processedScreenshots: 3, totalScreenshots: 6 });
    assert.deepEqual(JSON.parse(partialContext.content).intervals, [partialInterval]);
    assert.match(prompts[2], /The full transcript remains in the prompt/);
    assert.match(prompts[2], /DEMO-3/);
    writeFileSync(reportFile, JSON.stringify({ ...previous, status: 'completed' }));
    const afterCompletion = await (await request(summary)).json();
    assert.ok(afterCompletion.contextSources.includes('ai-screen-analysis · AI Screen Analysis · Jira issue timeline'));
    assert.ok(!afterCompletion.contextSources.some((source: string) => source.includes('Partial Jira issue timeline')));

    writeFileSync(reportFile, JSON.stringify({
        ...previous, status: 'completed', result: { ...previous.result, detections: [] },
    }));
    const withoutKeys = await (await request(summary)).json();
    assert.ok(withoutKeys.blockedBy, 'A complete report with no keys still requires an explicit skip');
    const skip = plugin + '/jira-issue-keys-skip?meetingId=' + id;
    const choice = await request(skip, 'POST', {});
    assert.equal(choice.status, 200);
    assert.equal((await choice.json()).summarySkipped, true);
    const afterSkip = await (await request(summary)).json();
    assert.equal(afterSkip.blockedBy, undefined);
    assert.ok(afterSkip.formVersion);
    assert.equal(prompts.length, 3, 'Skipping does not start a summary request');
});

test('a legacy report can recover times from the original numbered screenshots without sidecars', () => {
    const firstCapture = 1767225600000;
    const frames = [0, 15000, 30000].map((offset, index) => ({
        name: 'screenshot-' + String(index).padStart(6, '0') + '-' + (firstCapture + offset) + '.jpg',
        readSidecar: () => undefined,
        open() { throw Error('Timeline must not open image bytes'); },
    }));
    const report = { screenshots: 3, detections: [{ issueKey: 'DEMO-2', frames: [{ number: 1 }, { number: 2 }] }] };
    assert.deepEqual(legacyJiraTimeline(report, frames), {
        firstCaptureUnixMs: firstCapture,
        intervals: [{
            issueKey: 'DEMO-2', firstSeenUnixMs: firstCapture, lastSeenUnixMs: firstCapture + 15000,
            endCaptureUnixMs: firstCapture + 30000, endEstimated: true,
        }],
    });
    assert.deepEqual(legacyJiraTimeline(report, [frames[1], frames[0], frames[2]]).intervals, []);
});
