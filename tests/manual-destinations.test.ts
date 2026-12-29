import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../src/core/meetings/controller';
import type { SummarySchedule } from '../src/core/summary/instructions';
import { createApp } from '../src/server/app';
import { composeServices } from '../src/server/composition';
import { ScopedStore } from '../src/infrastructure/storage/scoped-store';

async function listen(t: TestContext, server: Server) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const address = server.address();
    assert(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
}

const summary = '/sessions/demo/summary';
const stt = '/sessions/demo/transcription';
const date = '2026-03-08T10:00:00Z';
const profile = { name: 'Office', baseUrl: 'http://office.invalid/v1', model: 'local', apiKey: 'office-secret' };
const cloud = 'https://api.openai.com/v1/chat/completions';
const old = { text: 'Old', provider: 'openai', model: 'gpt-4.1', prompt: 'Old prompt', createdAt: date, transcriptHash: 'old' };

async function fixture(t: TestContext, colors: readonly string[] = [], onImageRequest?: (attempt: number) => void) {
    const withFrame = colors.length > 0;
    const root = mkdtempSync(join(tmpdir(), 'manual-form-'));
    const dir = join(root, 'recordings/demo');
    mkdirSync(dir, {recursive:true});
    const save = (name: string, value: unknown) => writeFileSync(join(dir,name+'.json'),JSON.stringify(value));
    const transcript = (text: string) => save('transcription', {status:'completed',transcript:{
        audioFile:'audio.webm',audioFileId:'audio',language:'ru',diarize:false,model:'nova-3',createdAt:date,text,segments:[],
    }});
    const files = [{kind:'audio',id:'audio',name:'audio.webm',status:'ready'}];
    for (const [index, color] of colors.entries()) {
        const name = `screenshot-${String(index).padStart(6, '0')}-${1767225600000 + index * 1000}.jpg`;
        execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color='+color+':s=100x100','-frames:v','1',join(dir,name)]);
        files.push({kind:'screenshot',id:'screenshot-'+index,name,status:'ready'});
    }
    save('session',{id:'demo',status:'completed',meetingName:'Demo',createdAt:date,scheduleId:'daily',projectId:'team',
        files});
    writeFileSync(join(root,'projects.json'), JSON.stringify({projects:[{id:'team',name:'Team'}],deletedScheduleProjects:{}}));
    transcript('Original');
    const rules: SummarySchedule[] = [{id:'daily',name:'Daily',summaryPrompt:'First instructions'}];
    const calls: { url: string; body: string; authorization?: string | null }[] = [];
    const controller = new Controller(root, () => assert.fail('Unexpected meeting'));
    const services = composeServices(controller, {
        schedules: () => rules,
        aiFetch: async (url, init) => {
            calls.push({url:String(url),body:String(init?.body),authorization:new Headers(init?.headers).get('authorization')});
            if (withFrame) onImageRequest?.(calls.length);
            const content = withFrame ? '{"addressBarKey":null,"issueHeaderKey":null}' :
                JSON.parse(String(init?.body)).response_format ? '{"answer":"Demo","meetingIds":["demo"]}' : 'Done';
            return Response.json({choices:[{finish_reason:'stop',message:{content}}]});
        },
        jiraFetch: async url => {
            calls.push({url:String(url),body:''});
            return Response.json({key:'DEMO-2',fields:{summary:'Sample',description:'Private detail'}});
        },
    });
    t.after(async () => { await services.close(); rmSync(root,{recursive:true,force:true}); });
    await services.ready;
    services.ai.save({provider:'openai',model:'gpt-4.1',apiKey:'cloud-secret'});
    const {id} = services.compatibleModels.save(undefined,profile);
    services.ai.select(id);
    const base = await listen(t,createApp(controller,{services, publicDir:'public'}))+'/api';
    const get = async (path: string) => {
        const response = await fetch(base+path);
        assert.equal(response.status,200);
        return response.json();
    };
    const post = async (path: string, body: object, status: number, method='POST') => {
        const response = await fetch(base+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        assert.equal(response.status,status,await response.text());
    };
    async function finish(path: string) {
        const deadline = AbortSignal.timeout(5000);
        while (['processing','running'].includes((await get(path)).status)) await delay(5,undefined,{signal:deadline});
        assert.equal((await get(path)).status,'completed');
    }
    return {get, post, services, id, calls, rules, save, transcript, dir, finish, root};
}

for (const regenerate of [false, true]) {
    test('FV1 Jira fetch invalidates ' + (regenerate ? 'replacement' : 'first') + ' summary', async t => {
        const f = await fixture(t);
        f.services.ai.select('openai');
        f.transcript('DEMO-2');
        if (regenerate) f.save('summary', {status:'completed',result:old});
        await f.services.plugins.setEnabled('jira', true);
        await f.post('/plugins/jira/connection', {
            baseUrl:'https://demo.atlassian.net',email:'mock@example.org',apiToken:'fixture',
        }, 200, 'PUT');
        const first = await f.get(summary);
        const path = '/plugins/jira/issue-sources?meetingId=demo';
        const source = (await f.get(path)).sources.find((item: {id:string}) => item.id === 'transcript');
        await f.post(path, {source:'transcript',formVersion:source.formVersion}, 200);
        f.calls.length = 0;
        const fresh = await f.get(summary);
        assert.notEqual(first.formVersion, fresh.formVersion);
        assert.deepEqual(first.contextSources, []);
        assert.deepEqual(fresh.contextSources, ['jira · Jira Cloud']);
        assert.doesNotMatch(JSON.stringify(fresh), /Private detail|Sample/);
        await f.post(summary, {formVersion:first.formVersion,regenerate}, 409);
        const file = join(f.dir, 'summary.json');
        if (regenerate) assert.deepEqual(JSON.parse(readFileSync(file,'utf8')), {status:'completed',result:old});
        else assert.equal(existsSync(file), false);
        await f.services.plugins.setEnabled('jira', false);
        await f.post(summary, {formVersion:fresh.formVersion,regenerate}, 409);
        await f.post(summary, {formVersion:first.formVersion,regenerate}, 409);
        assert.deepEqual(f.calls, []);
        await f.services.plugins.setEnabled('jira', true);
        const reviewed = await f.get(summary);
        await f.post(summary, {formVersion:reviewed.formVersion,regenerate}, 202);
        await f.finish(summary);
        assert.deepEqual(f.calls.map(call => call.url), [cloud]);
        assert.match(f.calls[0].body, /Sample/);
        assert.match(f.calls[0].body, /Private detail/);
    });
}

for (const regenerate of [false,true]) {
    for (const change of ['provider','url','model','key','schedule model','effort','prompt','revision','unlink','transcript',...(regenerate?['result']:[])]) {
        test('F01 two tabs '+(regenerate?'replace':'generate')+' after '+change, async t => {
            const f = await fixture(t);
            const { services, rules, calls } = f;
            if (regenerate) f.save('summary',{status:'completed',result:old});
            const path = join(f.dir,'summary.json');
            if (change === 'effort') rules[0].summaryModel = {provider:'openai',model:'gpt-5',effort:'low'};
            const first = await f.get(summary);
            assert.doesNotMatch(JSON.stringify(first),/office-secret|cloud-secret/);
            let endpoint = profile.baseUrl+'/chat/completions';
            switch (change) {
                case 'provider': services.ai.select('openai'); endpoint = cloud; break;
                case 'url':
                    services.compatibleModels.save(f.id,{...profile,baseUrl:'https://replacement.invalid/api'});
                    endpoint = 'https://replacement.invalid/api/chat/completions'; break;
                case 'model': services.compatibleModels.save(f.id,{...profile,model:'new'}); break;
                case 'key': services.compatibleModels.save(f.id,{...profile,apiKey:'rotated'}); break;
                case 'schedule model': rules[0].summaryModel = {provider:'openai',model:'gpt-5'}; rules[0].revision = 'edited'; break;
                case 'effort': rules[0].summaryModel!.effort = 'high'; rules[0].revision = 'edited'; break;
                case 'prompt': rules[0].summaryPrompt = 'Another instruction'; break;
                case 'revision': rules[0].revision = 'different'; break;
                case 'unlink': rules.pop(); break;
                case 'transcript': f.transcript('Updated'); break;
                case 'result': f.save('summary',{status:'completed',result:{...old,text:'Changed'}}); break;
            }
            const before = regenerate && readFileSync(path);
            await f.post(summary,{regenerate},409);
            await f.post(summary,{regenerate,formVersion:first.formVersion},409);
            assert.equal(calls.length,0);
            if (before) assert.deepEqual(readFileSync(path),before);
            else assert.equal(existsSync(path),false);
            const fresh = await f.get(summary);
            assert.equal(fresh.destination.endpoint,endpoint);
            await f.post(summary,{regenerate,formVersion:fresh.formVersion},202);
            await f.finish(summary);
            assert.deepEqual(calls.map(c=>c.url),[endpoint]);
            const input = JSON.parse(calls[0].body);
            assert.equal(input.model,fresh.destination.model);
            assert.ok(input.messages[0].content.includes(fresh.instructions.prompt));
            // A schedule edit invalidates review but cannot redirect an existing recording.
            if (change === 'effort' || change === 'schedule model') {
                assert.equal(input.reasoning_effort, undefined);
                assert.equal(input.model, profile.model);
            }
            assert.ok(calls[0].body.includes(change === 'transcript'?'Updated':'Original'));
            assert.doesNotMatch(readFileSync(path,'utf8'),/formVersion|office-secret|cloud-secret/);
        });
    }
}

test('FV1 binds ordered plugin data and isolates the admitted snapshot before transport', async t => {
    const f = await fixture(t);
    const fragment = (content: string) => ({pluginId:'notes',source:'Notes',content});
    const original = [fragment('first-private'), fragment('second-private')];
    let fragments = original;
    let reads = 0;
    t.mock.method(f.services.plugins, 'beforeSummaryGeneration', async () => {
        reads++;
        return { fragments, warnings: [] };
    });
    const first = await f.get(summary);
    assert.doesNotMatch(JSON.stringify(first), /first-private/);
    for (const changed of [[], [fragment('changed'), original[1]], [...original].reverse()]) {
        fragments = changed;
        await f.post(summary, {formVersion:first.formVersion}, 409);
        assert.equal(existsSync(join(f.dir,'summary.json')), false);
        assert.deepEqual(f.calls, []);
    }
    fragments = original;
    const fresh = await f.get(summary);
    assert.equal(first.formVersion, fresh.formVersion);
    let admittedReads = 0;
    const service = f.services.summaries as unknown as { save(id: string, state: {status:string}): void };
    const save = service.save.bind(service);
    t.mock.method(service, 'save', (id: string, state: {status:string}) => {
        save(id, state);
        if (state.status === 'processing' && !admittedReads) {
            admittedReads = reads;
            fragments[0].content = 'unexpected';
            fragments.push(fragment('late-private'));
            f.services.ai.select('openai');
        }
    });
    await f.post(summary, {formVersion:fresh.formVersion}, 202);
    assert.equal(reads, admittedReads);
    assert.deepEqual(f.calls.map(call => call.url), [profile.baseUrl+'/chat/completions']);
    assert.match(f.calls[0].body, /first-private.*second-private/);
    assert.doesNotMatch(f.calls[0].body, /unexpected|late-private/);
    await f.finish(summary);
    assert.equal((await f.get(summary)).result.additionalContext.length, 2);
});

test('FV1 detects a write to an earlier source while another hook is pending', async t => {
    const f = await fixture(t);
    let content = 'reviewed';
    let mutate = false;
    t.mock.method(f.services.plugins, 'beforeSummaryGeneration', async () => {
        const fragments = [{pluginId:'notes',source:'Notes',content}];
        await delay(1);
        if (mutate) content = 'changed';
        return {fragments,warnings:[]};
    });
    const {formVersion} = await f.get(summary);
    mutate = true;
    await f.post(summary, {formVersion}, 409);
    assert.deepEqual(f.calls, []);
    assert.equal(existsSync(join(f.dir,'summary.json')), false);
});

test('F01 settings changed during context collection require a fresh selection',async t=>{
    const f = await fixture(t);
    const { formVersion } = await f.get(summary);
    t.mock.method(f.services.plugins,'beforeSummaryGeneration',async () => {
        f.services.ai.select('openai');
        f.services.compatibleModels.save(f.id,{...profile,baseUrl:'https://replacement.invalid'});
        return {fragments:[],warnings:[]};
    });
    await f.post(summary,{formVersion},409);
    assert.deepEqual(f.calls, []);
});

test('Overview binds the period, summaries and resolved endpoint',async t=>{
    const f = await fixture(t);
    const path = '/projects/team/overview';
    const range = {start:'2026-03-08T00:00:00Z',end:'2026-03-09T00:00:00Z'};
    const read = () => f.get(path+'?'+new URLSearchParams(range));
    f.save('summary',{status:'completed',result:old});
    for (const change of ['url','provider','summary']) {
        const {formVersion} = await read();
        const body = {...range,question:'What changed?'};
        if (change === 'url') f.services.compatibleModels.save(f.id,{...profile,baseUrl:'https://new.invalid'});
        if (change === 'provider') f.services.ai.select('openai');
        if (change === 'summary') f.save('summary',{status:'completed',result:{...old,text:'Changed'}});
        await f.post(path,body,409);
        await f.post(path,{...body,formVersion},409);
        assert.equal(f.calls.length,0);
        const fresh = await read();
        await f.post(path,{...body,formVersion:fresh.formVersion},200);
        assert.deepEqual(f.calls.map(c=>c.url),[change==='url'?'https://new.invalid/chat/completions':cloud]);
        f.calls.length=0;
    }
});

for (const provider of ['whisper','gigaam'] as const) test(provider+' binds the profile URL and opened audio file',async t=>{
    const f = await fixture(t);
    const requests: string[] = [];
    const receiver = () => listen(t,createServer(async (req,res)=>{
        requests.push('http://'+req.headers.host+req.url);
        for await (const _ of req) { /* drain test upload */ }
        res.end(JSON.stringify(req.url==='/health'?{status:'ok',model:'gigaam-v3-e2e-rnnt'}:
            req.url==='/ready'?{status:'ready'}:{text:'Test',segments:[]}));
    }));
    const a=await receiver(), b=await receiver();
    const audio = join(f.dir,'audio.webm');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:duration=1','-c:a','libopus',audio]);
    const settings = f.services.localSTT[provider].settings;
    const read = async () => (await f.get(stt)).destinations[0];
    const body = {provider,audioFileId:'audio'};
    settings.save(a);
    const first = await read();
    settings.save(b);
    await f.post(stt,{...body,formVersion:first.formVersion},409);
    await f.post(stt,body,409);
    const second = await read();
    writeFileSync(audio,readFileSync(audio));
    await f.post(stt,{...body,formVersion:second.formVersion},409);
    assert.equal(requests.length,0);
    const fresh = await read();
    assert.equal(new URL(fresh.endpoint).origin,b);
    await f.post(stt,{...body,formVersion:fresh.formVersion},202);
    await f.finish(stt);
    const upload = b + (provider === 'gigaam' ? '/v1/transcribe' : '/inference');
    assert.deepEqual(requests.map(url => url.split('?')[0]),
        provider === 'gigaam' ? [b + '/health', b + '/ready', upload] : [upload]);
});

for (const change of ['url','token','mapping','summary']) test('F02 two tabs after '+change,async t=>{
    const f = await fixture(t);
    const calls: {path:string; token:unknown; body:unknown}[]=[];
    const origin = await listen(t,createServer(async (req,res)=>{
        let body='';
        for await (const chunk of req) body+=chunk;
        calls.push({path:req.url!,token:req.headers['x-api-key'],body:JSON.parse(body)});
        res.writeHead(504).end();
    }));
    f.save('summary',{status:'completed',result:old});
    const plugin='/plugins/outgoing-webhooks/';
    const config={url:origin+'/private-path?secret=first',token:'hidden-token',mapping:[{field:'summary',key:'summary'}]};
    await f.services.plugins.setEnabled('outgoing-webhooks',true);
    await f.post(plugin+'connection',config,200,'PUT');
    const status = () => f.get(plugin+'status?meetingId=demo');
    const path = plugin+'send?meetingId=demo';
    const original = await status();
    if (change==='url') config.url=origin+'/private-path?secret=second';
    if (change==='mapping') config.mapping[0].key='notes';
    if (change==='token') config.token='replacement-token';
    if (change==='summary') f.save('summary',{status:'completed',result:{...old,text:'Replacement'}});
    else await f.post(plugin+'connection',config,200,'PUT');
    await f.post(path,{},409);
    await f.post(path,{formVersion:original.formVersion},409);
    assert.equal(calls.length,0);
    const directory = join(f.dir,'../../plugins/outgoing-webhooks');
    assert.deepEqual(existsSync(directory) ? readdirSync(directory) : [], []);
    const fresh = await status();
    assert.equal(fresh.status,'ready');
    assert.ok(fresh.destination.startsWith(origin));
    if (change==='url') assert.notEqual(fresh.destination,original.destination);
    assert.doesNotMatch(JSON.stringify([fresh,await f.get(plugin+'connection')]),/private-path|secret=|hidden-token|replacement-token/);
    await f.post(path,{formVersion:fresh.formVersion},200);
    assert.deepEqual(calls,[{path:config.url.slice(origin.length),token:config.token,
        body:{[config.mapping[0].key]:change==='summary'?'Replacement':'Old'}}]);
    const uncertain=await status();
    assert.equal(uncertain.status,'unconfirmed');
    const retry = {confirmRetry:true,confirmation:uncertain.confirmation,formVersion:uncertain.formVersion};
    config.mapping[0].key='changedAgain';
    await f.post(plugin+'connection',config,200,'PUT');
    await f.post(plugin+'send-again?meetingId=demo',retry,409);
    const current=await status();
    assert.equal(current.confirmation,uncertain.confirmation);
    await f.post(path,{formVersion:current.formVersion},409);
    assert.equal(calls.length,1);
    await f.post(plugin+'send-again?meetingId=demo',{...retry,formVersion:current.formVersion},200);
    assert.equal(calls.length,2);
});

test('Jira issue lookups bind the reviewed site and recognized keys before network',async t=>{
    const f=await fixture(t);
    await f.services.plugins.setEnabled('jira',true);
    const path='/plugins/jira/issue-sources?meetingId=demo';
    const configure = (site:string) => f.post('/plugins/jira/connection',{
        baseUrl:'https://'+site+'.atlassian.net',email:'mock@example.org',apiToken:'fixture',
    },200,'PUT');
    const form = async () => ({source:'transcript',formVersion:(await f.get(path)).sources[0].formVersion});
    await configure('first');
    f.transcript('DEMO-1');
    const first=await form();
    await configure('second');
    await f.post(path,first,409);
    const second=await form();
    f.transcript('DEMO-2');
    await f.post(path,second,409);
    assert.equal(f.calls.length,0);
    await f.post(path,await form(),200);
    assert.equal(f.calls.length,1);
    assert.ok(f.calls[0].url.startsWith('https://second.atlassian.net/rest/api/3/issue/DEMO-2?'));
});

test('AI Screen Analysis requires the reviewed profile and attempt limit for a single frame',async t=>{
    const f = await fixture(t,['blue']);
    const plugin = '/plugins/ai-screen-analysis/';
    const path = plugin+'jira-issue-keys?meetingId=demo';
    const run = plugin+'jira-issue-keys-run?meetingId=demo';
    await f.services.plugins.setEnabled('ai-screen-analysis',true);
    async function select() {
        const {models} = await f.get(plugin+'model');
        const {selection} = models.find((item:{id:string})=>item.id===f.id);
        await f.post(plugin+'model',{provider:f.id,selection},200,'PUT');
    }
    async function read() {
        const {formVersion,configuredModel,requestPreview} = await f.get(path);
        return {provider:f.id,selection:configuredModel.selection,formVersion,preview:requestPreview};
    }
    await select();
    const first = await read();
    f.services.compatibleModels.save(f.id,{...profile,baseUrl:'https://vision.invalid'});
    await select();
    await f.post(run,first,409);
    const next = await read();
    await f.post(plugin+'request-policy',{maxAttempts:1,retryPolicy:'none'},200,'PUT');
    await f.post(run,next,409);
    assert.equal(f.calls.length,0);
    await f.post(run,await read(),200);
    const deadline = AbortSignal.timeout(5000);
    while ((await f.get(path)).status==='running') await delay(5,undefined,{signal:deadline});
    assert.equal((await f.get(path)).status,'completed');
    assert.deepEqual(f.calls.map(call=>call.url),['https://vision.invalid/chat/completions']);
});


const visionPlugin = '/plugins/ai-screen-analysis/';
const visionStatus = visionPlugin+'jira-issue-keys?meetingId=demo';
const visionRun = visionPlugin+'jira-issue-keys-run?meetingId=demo';

async function configureVision(f: Awaited<ReturnType<typeof fixture>>, provider: string) {
    await f.services.plugins.setEnabled('ai-screen-analysis', true);
    const { models } = await f.get(visionPlugin+'model');
    const { selection } = models.find((model: {id:string}) => model.id === provider);
    await f.post(visionPlugin+'model', {provider, selection}, 200, 'PUT');
}

async function visionForm(f: Awaited<ReturnType<typeof fixture>>, endpoint: string, model: string) {
    const data = await f.get(visionStatus);
    const { configuredModel, formVersion, requestPreview } = data;
    assert.equal(configuredModel.endpoint, endpoint);
    assert.equal(configuredModel.model, model);
    assert.doesNotMatch(JSON.stringify(data), /office-secret|cloud-secret|vision-.*-key|credentialVersion/);
    return { provider:configuredModel.id, selection:configuredModel.selection, formVersion, preview:requestPreview };
}

for (const provider of ['compatible', 'openai']) {
    test('FV2 rotating only the ' + provider + ' key invalidates every part of the manual form', async t => {
        const f = await fixture(t, ['blue']);
        const compatible = provider === 'compatible';
        const id = compatible ? f.id : provider;
        const endpoint = compatible ? profile.baseUrl+'/chat/completions' : cloud;
        const model = compatible ? profile.model : 'gpt-4.1';
        await configureVision(f, id);
        const first = await visionForm(f, endpoint, model);
        if (compatible) f.services.compatibleModels.save(f.id, {...profile, apiKey:'vision-rotated-key'});
        else f.services.ai.save({provider, model, apiKey:'vision-rotated-key', activate:false});
        const fresh = await visionForm(f, endpoint, model);
        assert.notEqual(first.selection, fresh.selection);
        assert.notEqual(first.formVersion, fresh.formVersion);
        const directory = join(f.root, 'plugins/ai-screen-analysis');
        const files = readdirSync(directory);
        const savedModel = readFileSync(join(directory, 'model-settings.json'), 'utf8');
        assert.doesNotMatch(savedModel, /office-secret|cloud-secret|vision-rotated-key|selection/);
        for (const stale of [first, {...fresh, selection:first.selection}, {...fresh, formVersion:first.formVersion},
            {...fresh, preview:first.preview}]) {
            await f.post(visionRun, stale, 409);
            assert.deepEqual(f.calls, []);
            assert.deepEqual(readdirSync(directory), files);
            assert.equal((await f.get(visionStatus)).status, 'idle');
        }
        await f.post(visionPlugin+'model', {provider:id, selection:first.selection}, 409, 'PUT');
        await f.post(visionRun, fresh, 200);
        await f.finish(visionStatus);
        assert.deepEqual(f.calls.map(call => [call.url, call.authorization]), [[endpoint, 'Bearer vision-rotated-key']]);
        assert.equal(JSON.parse(f.calls[0].body).model, model);
        assert.match(f.calls[0].body, /data:image\/jpeg;base64,/);
        assert.equal((await f.get(visionStatus)).statistics.attempts, 1);
        for (const file of readdirSync(directory)) {
            assert.doesNotMatch(readFileSync(join(directory, file), 'utf8'), /office-secret|cloud-secret|vision-rotated-key|credentialVersion/);
        }
    });
}

test('FV2 a run keeps the reviewed connection across rotations before and during transport', async t => {
    const f = await fixture(t, ['blue', 'green'], attempt => {
        if (attempt === 1) f.services.compatibleModels.save(f.id, {
            ...profile, baseUrl:'https://replacement.invalid/v2', apiKey:'vision-in-flight-key',
        });
    });
    const endpoint = profile.baseUrl+'/chat/completions';
    await configureVision(f, f.id);
    const reviewed = await visionForm(f, endpoint, profile.model);
    let rotatedBeforeFirstRequest = false;
    const write = ScopedStore.prototype.write;
    t.mock.method(ScopedStore.prototype, 'write', function (this: ScopedStore, path: string[], value: unknown, durable?: boolean) {
        write.call(this, path, value, durable);
        const state = value as { status?: string; statistics?: { attempts: number } };
        if (path[1] === 'ai-screen-analysis' && state.status === 'running' && state.statistics?.attempts === 0 && !rotatedBeforeFirstRequest) {
            assert.deepEqual(f.calls, []);
            f.services.compatibleModels.save(f.id, {...profile, apiKey:'vision-before-first-key'});
            rotatedBeforeFirstRequest = true;
        }
    });
    await f.post(visionRun, reviewed, 200);
    await f.finish(visionStatus);
    assert.equal(rotatedBeforeFirstRequest, true);
    assert.deepEqual(f.calls.map(call => [call.url, call.authorization]), [
        [endpoint, 'Bearer '+profile.apiKey],
        [endpoint, 'Bearer '+profile.apiKey],
    ]);
    const result = await f.get(visionStatus);
    assert.equal(result.statistics.attempts, 2);
    assert.equal(result.statistics.succeeded, 2);
    assert.equal(result.canContinue, false);
    await f.post(visionRun, reviewed, 409);
    assert.equal(f.calls.length, 2);
    assert.deepEqual((await f.get(visionStatus)).result, result.result);
});
