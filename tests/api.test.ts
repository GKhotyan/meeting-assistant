import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, renameSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { Controller } from "./support/controller";
import { createApp } from "../src/server/app";
import { Scheduler } from "../src/core/scheduling/schedules";
async function app(password?: string, existingRoot?: string, publicOrigin?: string, deepgramFetch?: typeof fetch, aiFetch?: typeof fetch) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), "ea-api-"));
  const workers: any[] = [];
  const c = new Controller(root, () => {
    const w = new EventEmitter() as any;
    w.send = () => {};
    w.kill = () => {};
    workers.push(w);
    return w;
  });
  const server = createApp(c, {
    password,
    publicOrigin,
    deepgramFetch,
    aiFetch,
    publicDir: join(process.cwd(), "public"),
    scheduler: new Scheduler(root, c),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as any;
  return {
    c,
    root,
    workers,
    base: "http://127.0.0.1:" + addr.port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
test("Deepgram API keeps secrets private and checks drafts without saving them", async () => {
  const checked: string[] = [];
  const transport: typeof fetch = async (_url, options) => {
    checked.push((options?.headers as Record<string, string>).Authorization);
    return Response.json({ subject: "subject", accessor: "accessor" });
  };
  const a = await app(undefined, undefined, undefined, transport);
  const send = (method: string, value: unknown, suffix = "") => fetch(a.base + "/api/settings/deepgram" + suffix, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  try {
    assert.deepEqual(await (await fetch(a.base + "/api/settings/deepgram")).json(), { configured: false });
    assert.equal((await send("POST", {}, "/check")).status, 400);
    assert.equal((await send("PUT", { apiKey: "saved-secret" })).status, 200);
    assert.equal((await (await send("POST", { apiKey: "draft-secret" }, "/check")).json()).valid, true);
    assert.equal((await (await send("POST", { apiKey: "" }, "/check")).json()).valid, true);
    assert.deepEqual(checked, ["Token draft-secret", "Token saved-secret"]);
    assert.equal((await send("POST", { apiKey: "\n" }, "/check")).status, 400);
    for (const invalid of [null, [], { apiKey: 42 }, { apiKey: "bad\nkey" }, { apiKey: "" }])
      assert.equal((await send("PUT", invalid)).status, 400);
    const restored = await app(undefined, a.root, undefined, transport);
    try {
      assert.deepEqual(await (await fetch(restored.base + "/api/settings/deepgram")).json(), { configured: true });
      const preferences = await fetch(a.base + "/api/settings", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({botName: "Changed"})});
      assert.equal(preferences.status, 200);
      assert.deepEqual(await (await fetch(a.base + "/api/settings/deepgram")).json(), { configured: true });
      assert.deepEqual(await (await send("DELETE", {})).json(), { configured: false });
      assert.deepEqual(await (await fetch(restored.base + "/api/settings/deepgram")).json(), { configured: false });
    } finally { await restored.close(); }
  } finally { await a.close(); }
});
test("Deepgram routes require app authentication and reject cross-site writes/checks", async () => {
  const a = await app("secret");
  try {
    for (const [method, suffix] of [["GET", ""], ["PUT", ""], ["DELETE", ""], ["POST", "/check"]]) {
      const url = a.base + "/api/settings/deepgram" + suffix;
      const headers = { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from("assistant:secret").toString("base64") };
      assert.equal((await fetch(url, {method, headers: {"Content-Type": "application/json"}})).status, 401);
      if (method !== "GET") assert.equal((await fetch(url, {method, headers: {...headers, Origin: "https://evil.test"}, body: "{}"})).status, 403);
      else assert.equal((await fetch(url, {headers})).status, 200);
    }
  } finally { await a.close(); }
});
test("API stores name, rejects invalid input and concurrent launch", async () => {
  const a = await app();
  try {
    const req = (path: string, body: any) =>
      fetch(a.base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const settings = await fetch(a.base + "/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botName: "Notes" }),
    });
    assert.equal((await settings.json()).botName, "Notes");
    assert.equal(
      (
        await req("/api/sessions", {
          meetingUrl: "https://evil.test",
          botName: "A",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await req("/api/sessions", {
          meetingUrl: "https://zoom.us/j/12345678901",
          botName: "Notes",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await req("/api/sessions", {
          meetingUrl: "https://zoom.us/j/12345678901",
          botName: "Notes",
        })
      ).status,
      409,
    );
    assert.equal(
      (await (await fetch(a.base + "/api/sessions")).json()).sessions.length,
      1,
    );
  } finally {
    await a.close();
  }
});
test("API challenges missing credentials and rejects cross-site mutation", async () => {
  const a = await app("secret");
  try {
    assert.equal((await fetch(a.base + "/api/settings")).status, 401);
    const headers = {
      Authorization:
        "Basic " + Buffer.from("assistant:secret").toString("base64"),
    };
    assert.equal(
      (await fetch(a.base + "/api/settings", { headers })).status,
      200,
    );
    assert.equal(
      (
        await fetch(a.base + "/api/settings", {
          method: "PUT",
          headers: {
            ...headers,
            "Content-Type": "application/json",
            Origin: "https://evil.test",
          },
          body: '{"botName":"bad"}',
        })
      ).status,
      403,
    );
  } finally {
    await a.close();
  }
});
test("configured public origin allows proxy requests while rejecting other origins and spoofed forwarded hosts", async () => {
  const a = await app(undefined, undefined, "http://meeting-assistant.s.sandboxes.detmir-infra.ru/");
  try {
    const update = (origin: string) => fetch(a.base + "/api/settings", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Forwarded-Host": "evil.test",
        "X-Forwarded-Proto": "https",
      },
      body: '{"botName":"Proxy Notes"}',
    });
    const result = await update("http://meeting-assistant.s.sandboxes.detmir-infra.ru");
    assert.equal(result.status, 200);
    assert.equal((await result.json()).botName, "Proxy Notes");
    for (const origin of ["https://evil.test", "http://meeting-assistant.s.sandboxes.detmir-infra.ru.evil.test", "https://meeting-assistant.s.sandboxes.detmir-infra.ru", a.base, "null", "invalid"]) {
      assert.equal((await update(origin)).status, 403, origin);
    }
  } finally {
    await a.close();
  }
});
test("API only downloads manifest files and refuses traversal", async () => {
  const a = await app();
  try {
    const id = "session-test";
    mkdirSync(join(a.root, "recordings", id));
    writeFileSync(join(a.root, "recordings", id, "audio.webm"), "audio");
    (a.c as any).sessions.set(id, {
      id,
      status: "completed",
      botName: "A",
      createdAt: "2026",
      files: [
        {
          id: "audio",
          name: "audio.webm",
          status: "ready",
          kind: "audio",
          bytes: 5,
        },
      ],
    });
    const result = await fetch(a.base + "/api/sessions/" + id + "/files/audio");
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "audio");
    assert.equal(
      (await fetch(a.base + "/api/sessions/" + id + "/files/unknown")).status,
      404,
    );
    writeFileSync(join(a.root, "recordings", id, "shot.jpg"), "jpeg");
    (a.c as any).sessions.get(id).files.push({ id: "screenshot-000000", name: "shot.jpg", kind: "screenshot", status: "ready", bytes: 4 });
    const shot = await fetch(a.base + "/api/sessions/" + id + "/files/screenshot-000000");
    assert.equal(shot.headers.get("content-type"), "image/jpeg");
    assert.equal(await shot.text(), "jpeg");
    (a.c as any).sessions.get(id).files[0].name = "../../settings.json";
    assert.equal(
      (await fetch(a.base + "/api/sessions/" + id + "/files/audio")).status,
      404,
    );
  } finally {
    await a.close();
  }
});

test("DELETE permanently removes a finished session and all its files, preserving other sessions", async () => {
  const a = await app();
  try {
    for (const id of ["delete-me", "keep-me"]) {
      const dir = join(a.root, "recordings", id);
      mkdirSync(join(dir, "audio-parts"), { recursive: true });
      for (const file of ["audio.webm", "screen.mp4", "shot.jpg", "worker.log", "audio-parts/000000.webm"])
        writeFileSync(join(dir, file), "data");
      const session = { id, status: "completed", botName: "Notes", createdAt: "2026", files: [] };
      writeFileSync(join(dir, "session.json"), JSON.stringify(session));
      (a.c as any).sessions.set(id, session);
    }
    const response = await fetch(a.base + "/api/sessions/delete-me", {
      method: "DELETE", headers: { "Content-Type": "application/json" },
    });
    assert.equal(response.status, 200);
    assert.equal(existsSync(join(a.root, "recordings", "delete-me")), false);
    assert.equal(a.c.getSession("delete-me"), undefined);
    assert.equal(existsSync(join(a.root, "recordings", "keep-me", "audio.webm")), true);
    const restored = new Controller(a.root, () => { throw Error("unused"); });
    assert.deepEqual(restored.list().map(s => s.id), ["keep-me"]);
    assert.equal((await fetch(a.base + "/api/sessions/delete-me")).status, 404);
    assert.equal((await fetch(a.base + "/api/sessions/delete-me/files/audio")).status, 404);
  } finally { await a.close(); }
});

test("DELETE rejects active sessions and cross-site requests", async () => {
  const a = await app();
  try {
    const session = await a.c.startSession({ meetingUrl: "https://zoom.us/j/12345678901", botName: "Notes" });
    const url = a.base + "/api/sessions/" + session.id;
    const headers = { "Content-Type": "application/json" };
    assert.equal((await fetch(url, { method: "DELETE", headers })).status, 409);
    assert.equal(existsSync(join(a.root, "recordings", "Meeting_" + session.id, "session.json")), true);
    assert.equal((await fetch(url, { method: "DELETE", headers: { ...headers, Origin: "https://evil.test" } })).status, 403);
    assert.equal((await fetch(a.base + "/api/sessions/unknown", { method: "DELETE", headers })).status, 404);
  } finally { await a.close(); }
});

test("schedule API creates, lists, edits, pauses and deletes recurring meetings", async () => {
  const a = await app();
  try {
    const headers = { "Content-Type": "application/json" };
    const input = { name: "Daily", weekdays: [1, 2, 4, 5], time: "10:00", timeZone: "Europe/Moscow",
      meetingUrl: "https://zoom.us/j/12345678901", recordingMode: "audio" };
    const response = await fetch(a.base + "/api/schedules", { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.equal(created.name, "Daily");
    assert.ok(created.nextRunAt);
    const list = await (await fetch(a.base + "/api/schedules")).json();
    assert.equal(list.schedules.length, 1);
    const url = a.base + "/api/schedules/" + created.id;
    const paused = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ enabled: false, name: "Grooming" }) });
    assert.equal(paused.status, 200);
    assert.equal((await paused.json()).enabled, false);
    assert.equal((await fetch(url, { method: "PUT", headers, body: '{"time":"25:00"}' })).status, 400);
    assert.equal((await fetch(url, { method: "DELETE", headers })).status, 200);
    assert.equal((await (await fetch(a.base + "/api/schedules")).json()).schedules.length, 0);
    assert.equal((await fetch(url, { method: "PUT", headers, body: "{}" })).status, 404);
    assert.equal((await fetch(a.base + "/api/schedules", { method: "POST", headers, body: "null" })).status, 400);
    assert.equal((await fetch(a.base + "/api/schedules", { method: "POST", headers: { ...headers, Origin: "https://evil.test" }, body: JSON.stringify(input) })).status, 403);
  } finally { await a.close(); }
});

test("schedule API requires authentication when the app is protected", async () => {
  const a = await app("secret");
  try {
    assert.equal((await fetch(a.base + "/api/schedules")).status, 401);
    assert.equal((await fetch(a.base + "/api/schedules", { headers: {
      Authorization: "Basic " + Buffer.from("assistant:secret").toString("base64"),
    } })).status, 200);
  } finally { await a.close(); }
});

test("named folder recordings download and delete through UUID API routes after restart", async () => {
  const a = await app();
  let restored: Awaited<ReturnType<typeof app>> | undefined;
  try {
    const response = await fetch(a.base + "/api/sessions", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        botName: "Notes", meetingName: "PIM Daily", meetingUrl: "https://zoom.us/j/12345678901",
      }) });
    assert.equal(response.status, 201);
    const session = await response.json();
    const dir = join(a.root, "recordings", "PIM_Daily_" + session.id);
    writeFileSync(join(dir, "audio.webm"), "audio");
    a.workers[0].emit("message", { type: "done", files: [{ id: "audio", name: "audio.webm", status: "ready", kind: "audio", bytes: 5 }] });
    a.workers[0].emit("exit", 0, null);
    restored = await app(undefined, a.root);
    const result = await fetch(restored.base + "/api/sessions/" + session.id + "/files/audio");
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "audio");
    assert.equal(restored.c.getSession(session.id)?.meetingName, "PIM Daily");
    const deletion = await fetch(restored.base + "/api/sessions/" + session.id, { method: "DELETE", headers: { "Content-Type": "application/json" } });
    assert.equal(deletion.status, 200);
    assert.equal(existsSync(dir), false);
    assert.equal(restored.c.list().length, 0);
  } finally { await restored?.close(); await a.close(); }
});

test('transcription API runs in background, protects uploads/deletion and supports seek ranges', async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const a=await app(undefined,undefined,undefined,async()=>{
    await gate; return Response.json({results:{channels:[{alternatives:[{transcript:'Meeting notes'}]}],utterances:[{start:1,end:2,transcript:'Meeting notes'}]}});
  });
  try {
    const session=await a.c.startSession({meetingUrl:'https://zoom.us/j/12345678901',meetingName:'Daily',botName:'Notes'});
    const id=session.id, dir=a.c.getSessionDirectory(id), base=a.base+'/api/sessions/'+id;
    writeFileSync(join(dir,'audio.webm'),'0123456789');
    a.workers[0].emit('message',{type:'done',files:[{id:'audio',name:'audio.webm',kind:'audio',status:'ready',bytes:10,startedAtMs:0}]});
    a.workers[0].emit('exit',0,null);
    const headers={'Content-Type':'application/json'};
    await fetch(a.base+'/api/settings/deepgram',{method:'PUT',headers,body:JSON.stringify({apiKey:'fixture-key'})});
    assert.equal((await fetch(base+'/transcription',{method:'POST',headers:{...headers,Origin:'https://evil.test'},body:'{}'})).status,403);
    const start=await fetch(base+'/transcription',{method:'POST',headers,body:'{}'});
    assert.equal(start.status,202); assert.equal((await start.json()).status,'processing');
    assert.equal((await fetch(base+'/transcription',{method:'POST',headers,body:'{}'})).status,409);
    assert.equal((await fetch(base,{method:'DELETE',headers})).status,409);
    assert.equal((await (await fetch(a.base+'/api/sessions')).json()).sessions[0].transcription.status,'processing');
    release();
    let result;
    for(let i=0;i<100;i++) {
      result=await (await fetch(base+'/transcription')).json();
      if(result.status!=='processing')break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal(result.status,'completed'); assert.equal(result.transcript.text,'Meeting notes');
    for(const [range,want,contentRange] of [['bytes=2-5','2345','bytes 2-5/10'],['bytes=7-','789','bytes 7-9/10'],['bytes=-3','789','bytes 7-9/10']]) {
      const audio=await fetch(base+'/files/audio?play=1',{headers:{Range:range}});
      assert.equal(audio.status,206); assert.equal(audio.headers.get('content-range'),contentRange);
      assert.match(audio.headers.get('content-disposition')! ,/^inline/);
      assert.equal(await audio.text(),want);
    }
    assert.equal((await fetch(base+'/files/audio',{headers:{Range:'bytes=99-'}})).status,416);
    assert.equal((await fetch(base,{method:'DELETE',headers})).status,200);
  } finally {release();await a.close();}
});

test('transcription endpoints require authentication',async()=>{
  const a=await app('secret');
  try {for(const method of ['GET','POST'])assert.equal((await fetch(a.base+'/api/sessions/test/transcription',{method,headers:{'Content-Type':'application/json'}})).status,401);}
  finally {await a.close();}
});

test("AI settings API preserves provider credentials, checks drafts and removes only selected keys", async () => {
  const checked: string[] = [];
  const transport: typeof fetch = async (_url, options) => {
    checked.push((options?.headers as Record<string,string>).Authorization);
    return Response.json({data:[{id:'fixture-model'}]});
  };
  const a=await app(undefined,undefined,undefined,undefined,transport);
  const send=(method: string, value: unknown, suffix='')=>fetch(a.base+'/api/settings/ai'+suffix,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  try {
    assert.equal((await fetch(a.base+'/api/settings/ai')).status,200);
    assert.equal((await send('POST',{provider:'openai'},'/check')).status,400);
    const saved=await send('PUT',{provider:'openai',model:'gpt-4.1',effort:'default',apiKey:'saved-secret'});
    assert.equal(saved.status,200);
    assert.equal(JSON.stringify(await saved.json()).includes('saved-secret'),false);
    assert.equal((await (await send('POST',{provider:'openai',apiKey:'draft-secret'},'/check')).json()).valid,true);
    assert.equal((await (await send('POST',{provider:'openai'},'/check')).json()).valid,true);
    assert.deepEqual(checked,['Bearer draft-secret','Bearer saved-secret']);
    for(const invalid of [null,[],{provider:'other'},{provider:'openai',apiKey:42},{provider:'openai',apiKey:'bad\nkey'}])assert.equal((await send('POST',invalid,'/check')).status,400);
    assert.equal((await send('PUT',{provider:'zai',model:'glm-4.7',apiKey:'zai-secret'})).status,200);
    const removed=await (await send('DELETE',{provider:'openai'})).json();
    assert.equal(removed.providers.openai.configured,false);assert.equal(removed.providers.zai.configured,true);
    assert.equal((await send('PATCH',{})).status,405);
  } finally {await a.close();}
});
test("AI settings routes require authentication and reject cross-site changes", async () => {
 const a=await app('secret');
 try {
  for(const [method,suffix] of [['GET',''],['PUT',''],['DELETE',''],['POST','/check']]){
   const url=a.base+'/api/settings/ai'+suffix;
   assert.equal((await fetch(url,{method,headers:{'Content-Type':'application/json'}})).status,401);
   if(method!=='GET')assert.equal((await fetch(url,{method,headers:{'Content-Type':'application/json',Origin:'https://evil.test',Authorization:'Basic '+Buffer.from('assistant:secret').toString('base64')},body:'{}'})).status,403);
  }
 } finally {await a.close();}
});
test('AI settings browser script is served by the real HTTP application', async () => {
 const a=await app();
 try {
  const response=await fetch(a.base+'/ai-settings.js');
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type')||'',/javascript/);
  assert.match(await response.text(),/\/api\/settings\/ai/);
 }finally{await a.close();}
});
test('schedule API stores full-length Unicode summary prompts and validates updates', async () => {
 const a=await app();
 const headers={'Content-Type':'application/json'};
 const input={name:'Daily',meetingUrl:'https://zoom.us/j/12345678901',weekdays:[1],time:'10:00',timeZone:'Europe/Moscow',recordingMode:'audio',summaryPrompt:'я'.repeat(8000)};
 try {
  const response=await fetch(a.base+'/api/schedules',{method:'POST',headers,body:JSON.stringify(input)});
  assert.equal(response.status,201);const created=await response.json();assert.equal(created.summaryPrompt,input.summaryPrompt);
  const updated=await fetch(a.base+'/api/schedules/'+created.id,{method:'PUT',headers,body:JSON.stringify({summaryPrompt:'x'.repeat(8001)})});
  assert.equal(updated.status,400);
  assert.equal((await (await fetch(a.base+'/api/schedules')).json()).schedules[0].summaryPrompt,input.summaryPrompt);
  const defaults=await (await fetch(a.base+'/api/summary-instructions')).json();
  assert.equal(defaults.maxLength,8000);assert.match(defaults.defaultPrompt,/Action items/);
  const script=await fetch(a.base+'/schedule-summary.js');assert.equal(script.status,200);assert.match(script.headers.get('content-type')||'',/javascript/);
 } finally {await a.close();}
});

test('summary API runs explicit paid jobs, protects inputs, downloads Markdown and preserves result on reload', async () => {
 const root=mkdtempSync(join(tmpdir(),'summary-api-')),dir=join(root,'recordings','Daily_summary-id');mkdirSync(dir,{recursive:true});
 const transcript={audioFileId:'audio',audioFile:'audio.webm',language:'ru',diarize:false,model:'nova-3',createdAt:'2026-11-23T09:00:00Z',text:'Иван отправит отчёт.',segments:[]};
 writeFileSync(join(dir,'session.json'),JSON.stringify({id:'summary-id',meetingName:'Daily',botName:'Notes',status:'completed',createdAt:'2026-11-23T08:00:00Z',files:[]}));
 writeFileSync(join(dir,'transcription.json'),JSON.stringify({status:'completed',transcript}));
 let calls=0,release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
 const a=await app(undefined,root,undefined,undefined,async()=>{calls++;await gate;return Response.json({choices:[{message:{content:'## Задачи\n- Иван отправит отчёт.'},finish_reason:'stop'}]});});
 const send=(path:string,method='GET',value:unknown={})=>fetch(a.base+path,{method,...(method!=='GET'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(value)}:{})});
 const path='/api/sessions/summary-id/summary';
 try {
  assert.equal((await send('/api/settings/ai','PUT',{provider:'openai',model:'gpt-4.1',apiKey:'fixture-summary-secret'})).status,200);
  assert.equal((await (await send(path)).json()).status,'idle');assert.equal(calls,0);
  assert.equal((await send(path+'/download')).status,404);
  assert.equal((await send(path,'POST',null)).status,400);
  assert.equal((await send(path,'POST')).status,202);
  assert.equal((await send(path,'POST')).status,409);
  assert.equal((await send('/api/sessions/summary-id/transcription','POST')).status,409);
  assert.equal((await send('/api/sessions/summary-id','DELETE')).status,409);
  const listing=await (await send('/api/sessions')).json();assert.equal(listing.sessions[0].summary.status,'processing');
  release();let state:any;
  for(let i=0;i<50;i++){state=await (await send(path)).json();if(state.status!=='processing')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(state.status,'completed');assert.equal(calls,1);assert.equal(JSON.stringify(state).includes('fixture-summary-secret'),false);
  const download=await send(path+'/download');assert.match(download.headers.get('content-type')!,/text\/markdown/);assert.match(download.headers.get('content-disposition')!,/attachment/);assert.match(await download.text(),/Иван отправит/);
  assert.equal((await send(path,'POST')).status,409);
  const restored=await app(undefined,root);try{assert.equal((await (await fetch(restored.base+path)).json()).result.text,state.result.text);}finally{await restored.close();}
  assert.equal((await send('/api/sessions/missing/summary')).status,404);
  assert.equal((await send(path,'PUT')).status,405);
  assert.equal((await send('/meeting-summary.js')).status,200);
 } finally {release();await a.close();}
});

test('AI provider selection is independent of editing either provider configuration',async()=>{
 const a=await app();const send=(path:string,value:unknown)=>fetch(a.base+path,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
 try{
  await send('/api/settings/ai',{provider:'zai',model:'glm-4.7',apiKey:'z-secret'});
  const saved=await (await send('/api/settings/ai',{provider:'openai',model:'gpt-5',effort:'high',apiKey:'o-secret',activate:false})).json();
  assert.equal(saved.provider,'zai');assert.equal(saved.providers.openai.configured,true);assert.equal(saved.providers.zai.configured,true);
  const response=await send('/api/settings/ai/provider',{provider:'openai'});assert.equal(response.status,200);
  const selected=await response.json();assert.equal(selected.provider,'openai');assert.deepEqual(selected.providers,saved.providers);
  for(const value of [null,[],{provider:'invalid'}])assert.equal((await send('/api/settings/ai/provider',value)).status,400);
  assert.equal(JSON.stringify(selected).includes('secret'),false);
 }finally{await a.close();}
});

test('summary API previews current schedule prompt and regeneration replaces an older default prompt',async()=>{
 const root=mkdtempSync(join(tmpdir(),'summary-current-prompt-')),dir=join(root,'recordings','Daily_linked-id');mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'session.json'),JSON.stringify({id:'linked-id',meetingName:'Daily',botName:'Notes',status:'completed',createdAt:'2026-11-23T08:00:00Z',files:[]}));
 writeFileSync(join(dir,'transcription.json'),JSON.stringify({status:'completed',transcript:{audioFileId:'audio',audioFile:'audio.webm',language:'ru',diarize:false,model:'nova-3',createdAt:'2026-11-23T09:00:00Z',text:'A decision.',segments:[]}}));
 writeFileSync(join(root,'schedules.json'),JSON.stringify([{id:'daily-rule',name:'Daily',meetingUrl:'https://zoom.us/j/12345678901',weekdays:[1],time:'10:00',timeZone:'Europe/Moscow',recordingMode:'audio',enabled:false,summaryPrompt:'Only thematic bullets, no names.',lastRun:{status:'started',sessionId:'linked-id',scheduledAt:'2026-11-23T08:00:00Z'}}]));
 let system='';const a=await app(undefined,root,undefined,undefined,async(_url,options)=>{system=JSON.parse(options!.body as string).messages[0].content;return Response.json({choices:[{message:{content:'## Основные итоги\n- A decision.'},finish_reason:'stop'}]});});
 const send=(path:string,method='GET',value:unknown={})=>fetch(a.base+path,{method,...(method!=='GET'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(value)}:{})});
 const path='/api/sessions/linked-id/summary';
 try{
  await send('/api/settings/ai','PUT',{provider:'openai',model:'gpt-4.1',apiKey:'fixture-secret'});
  const idle=await(await send(path)).json();assert.equal(idle.instructions.prompt,'Only thematic bullets, no names.');assert.equal(idle.instructions.promptOrigin,'schedule');
  assert.equal(a.c.getSession('linked-id')?.scheduleId,'daily-rule');
  await send(path,'POST');let first:any;
  for(let i=0;i<50;i++){first=await(await send(path)).json();if(first.status!=='processing')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(first.result.prompt,'Only thematic bullets, no names.');assert.match(system,/Only thematic bullets/);
  await send('/api/schedules/daily-rule','PUT',{summaryPrompt:'NEW FORMAT ONLY'});
  const changed=await(await send(path)).json();assert.equal(changed.instructionsChanged,true);assert.equal(changed.stale,true);assert.equal(changed.result.prompt,first.result.prompt);
  await send(path,'POST',{regenerate:true});let updated:any;
  for(let i=0;i<50;i++){updated=await(await send(path)).json();if(updated.status!=='processing')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(updated.result.prompt,'NEW FORMAT ONLY');assert.equal(updated.stale,false);assert.match(system,/NEW FORMAT ONLY/);
 }finally{await a.close();}
});

test("startup isolates damaged snapshots and rejects linked recording paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "meeting-discovery-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const recordings = join(root, "recordings");
  const external = join(root, "outside");
  mkdirSync(external);
  mkdirSync(recordings);
  const media = {id: "audio", name: "audio.webm", status: "ready", kind: "audio", bytes: 7};
  const snapshot = (id: string) => JSON.stringify({id, createdAt: "2026", status: "completed", files: [media]});
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const named = "Daily_" + ids[1];
  const broken = '{"private":"https://zoom.us/j/123456789?pwd=fixture"';
  const invalid = JSON.stringify({id: "invalid", status: "queued", files: []});
  for (const [folder, data] of [[ids[0], snapshot(ids[0])], [named, snapshot(ids[1])], ["broken", broken], ["invalid", invalid]]) {
    mkdirSync(join(recordings, folder));
    writeFileSync(join(recordings, folder, "session.json"), data);
  }
  const outsideSnapshot = snapshot("outside").replace("completed", "recording");
  writeFileSync(join(external, "session.json"), outsideSnapshot);
  writeFileSync(join(external, "audio.webm"), "private");
  symlinkSync(external, join(recordings, "linked-directory"));
  mkdirSync(join(recordings, "linked-file"));
  symlinkSync(join(external, "session.json"), join(recordings, "linked-file", "session.json"));
  const warnings = t.mock.method(console, "warn", () => {});
  const a = await app(undefined, root);
  t.after(a.close);
  const response = await fetch(a.base + "/api/sessions");
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).sessions.map((s: {id: string}) => s.id).sort(), ids);
  assert.equal(readFileSync(join(recordings, "broken/session.json"), "utf8"), broken);
  assert.equal(readFileSync(join(recordings, "invalid/session.json"), "utf8"), invalid);
  const messages = warnings.mock.calls.map(c => c.arguments.join(" ")).join("\n");
  assert.match(messages, /invalid JSON in session\.json/);
  assert.match(messages, /invalid fields in session\.json/);
  assert.doesNotMatch(messages, /zoom|private|pwd|fixture/i);
  for (const suffix of ["", "/files/audio"])
    assert.equal((await fetch(a.base + "/api/sessions/outside" + suffix)).status, 404);
  renameSync(join(recordings, named), join(root, "original"));
  symlinkSync(external, join(recordings, named));
  for (const suffix of ["/files/audio", "/transcription", "/summary"])
    assert.equal((await fetch(a.base + "/api/sessions/" + ids[1] + suffix)).status, 404);
  assert.throws(() => a.c.associateSchedule(ids[1], "schedule"));
  assert.deepEqual(readdirSync(external).sort(), ["audio.webm", "session.json"]);
  assert.equal(readFileSync(join(external, "session.json"), "utf8"), outsideSnapshot);
  assert.equal(readFileSync(join(external, "audio.webm"), "utf8"), "private");
});

test("project assignments preserve omitted fields, validate IDs and filter history before pagination", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "projects-api-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (let day = 1; day <= 12; day++) {
    const id = "recording-" + day;
    const dir = join(root, "recordings", id);
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, "session.json"), JSON.stringify({
      id, meetingName: "Обзор", botName: "Notes", status: "completed", files: [],
      createdAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
      ...(day < 4 ? {scheduleId: "weekly"} : {}),
    }));
  }
  writeFileSync(join(root, "schedules.json"), JSON.stringify([{
    id: "weekly", name: "Обзор", meetingUrl: "https://zoom.us/j/12345678901",
    weekdays: [2], time: "10:00", timeZone: "UTC", recordingMode: "audio", enabled: false,
    lastRun: {status: "started", sessionId: "recording-12", scheduledAt: "2026-01-12T00:00:00Z"},
  }]));
  const a = await app(undefined, root);
  t.after(a.close);
  const send = (path: string, method: string, value: unknown) => fetch(a.base + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(value),
  });
  const project = await (await send("/api/projects", "POST", {name: "Разработка"})).json();
  assert.ok(project.id);
  for (const projectId of ["missing-project", {}, false]) {
    assert.equal((await send("/api/schedules/weekly", "PUT", {projectId})).ok, false);
    assert.equal((await send("/api/sessions/recording-12/project", "PUT", {projectId})).ok, false);
    assert.equal((await send("/api/sessions", "POST", {meetingUrl: "https://zoom.us/j/12345678901", botName: "Assistant", projectId})).ok, false);
  }
  assert.equal(a.workers.length, 0);
  assert.equal((await send("/api/schedules/weekly", "PUT", {projectId: project.id})).ok, true);
  assert.equal((await send("/api/schedules/weekly", "PUT", {name: "Новое название"})).ok, true);
  assert.equal((await send("/api/sessions/recording-1/project", "PUT", {projectId: null})).status, 409);
  const legacy = await (await fetch(a.base + "/api/sessions/recording-12")).json();
  assert.equal(legacy.projectId, null);
  assert.equal(legacy.projectFromSchedule, false);
  assert.equal((await send("/api/sessions/recording-12/project", "PUT", {projectId: project.id})).ok, true);
  assert.equal((await send("/api/sessions/recording-12/project", "PUT", {projectId: null})).ok, true);
  const secondPage = await (await fetch(a.base + "/api/projects/" + project.id + "?page=2&limit=2")).json();
  assert.equal(secondPage.total, 3);
  assert.deepEqual(secondPage.sessions.map((s: {id: string}) => s.id), ["recording-1"]);
  const clear = await send("/api/schedules/weekly", "PUT", {projectId: null});
  assert.equal(clear.ok, true);
  assert.equal((await (await fetch(a.base + "/api/projects/" + project.id)).json()).total, 0);
  const started = await send("/api/sessions", "POST", {
    meetingUrl: "https://zoom.us/j/12345678901", botName: "Assistant", projectId: project.id,
  });
  assert.equal(started.status, 201);
  const session = await started.json();
  const detail = await (await fetch(a.base + "/api/sessions/" + session.id)).json();
  assert.equal(detail.projectId, project.id);
  assert.equal(detail.projectFromSchedule, false);
});
