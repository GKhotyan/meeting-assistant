import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Controller } from "./support/controller";
import { ZoomSettings } from "../src/infrastructure/settings/zoom-settings";
const input = {
  meetingUrl: "https://zoom.us/j/12345678901?pwd=secret",
  botName: "Engineering Assistant",
};
test('Zoom authentication reaches workers privately and disconnect does not change their snapshot',async()=>{
  const {c,root}=setup();
  const z=new ZoomSettings(root);
  const auth:any={cookies:[{name:'cred',value:'zoom-private',domain:'.zoom.us',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'Lax'}],origins:[]};
  z.save('bot@example.com',auth);
  let sent:any;
  const w=new EventEmitter() as any;w.send=(m:any)=>{if(m.type==='start')sent=m;else setImmediate(()=>w.emit('exit',0));};w.kill=()=>{};
  (c as any).spawnWorker=()=>w;
  const session=await c.startSession(input);
  assert.deepEqual(sent.zoomState,auth);
  assert.equal(JSON.stringify(session).includes('zoom-private'),false);
  assert.equal(readFileSync(join(c.getSessionDirectory(session.id),'session.json'),'utf8').includes('zoom-private'),false);
  z.disconnect();assert.deepEqual(sent.zoomState,auth);
  await c.stopSession(session.id);
  z.save('bot@example.com',auth);z.markExpired();
  await assert.rejects(()=>c.startSession(input),/sign.in required/i);
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "ea-test-"));
  const workers: any[] = [];
  const c = new Controller(root, () => {
    const w = new EventEmitter() as any;
    w.send = (m: any) => {
      if (m.type === "stop") setImmediate(() => w.emit("exit", 0, null));
    };
    w.kill = () => w.emit("exit", null, "SIGKILL");
    workers.push(w);
    return w;
  });
  return { c, root, workers };
}
test('expired accounts with saved passwords reach the worker without disclosing the password',async()=>{
  const {c,root}=setup();const z=new ZoomSettings(root);
  const state:any={cookies:[{name:'cred',value:'private',domain:'.zoom.us',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'Lax'}],origins:[]};
  z.save('bot@example.com',state,'never-send-password');z.markExpired();
  let sent:any;const w=new EventEmitter() as any;w.send=(m:any)=>{sent=m;if(m.type==='stop')setImmediate(()=>w.emit('exit'));};w.kill=()=>{};
  (c as any).spawnWorker=()=>w;
  const session=await c.startSession(input);
  assert.equal(sent.zoomRoot,root);assert.equal(sent.zoomState,undefined);
  assert.equal(JSON.stringify(sent).includes('never-send-password'),false);
  await c.stopSession(session.id);
});
test('controller serializes recovered-session persistence and rejects disconnected or replaced account revisions',async()=>{
  const {c,root,workers}=setup(),z=new ZoomSettings(root);
  const state:any={cookies:[{name:'cred',value:'old',domain:'.zoom.us',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'Lax'}],origins:[]};
  const fresh={...state,cookies:[{...state.cookies[0],value:'fresh'}]};
  z.save('bot@example.com',state,'saved-password');const revision=z.recoveryAccount()!.revision;
  const session=await c.startSession(input);const replies:any[]=[];workers[0].send=(m:any)=>{replies.push(m);if(m.type==='stop')setImmediate(()=>workers[0].emit('exit'));};
  workers[0].emit('message',{type:'zoom_recovery_result',revision,zoomState:fresh});
  assert.deepEqual(z.session(),fresh);assert.equal(replies.at(-1).saved,true);
  z.disconnect();
  workers[0].emit('message',{type:'zoom_recovery_result',revision,zoomState:fresh});
  assert.equal(z.metadata().status,'not_connected');assert.equal(replies.at(-1).saved,false);
  z.save('new@example.com',state,'new-password');
  workers[0].emit('message',{type:'zoom_recovery_result',revision});
  assert.equal(z.metadata().email,'new@example.com');assert.equal(z.metadata().status,'connected');assert.equal(replies.at(-1).saved,false);
  await c.stopSession(session.id);
});
test("controller admits one concurrent session and rejects a second", async () => {
  const { c } = setup();
  const results = await Promise.allSettled([
    c.startSession(input),
    c.startSession(input),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(
    (results.find((x) => x.status === "rejected") as PromiseRejectedResult)
      .reason.status,
    409,
  );
  await c.stopSession(c.list()[0].id);
});
test("controller stop is idempotent and waits for worker exit", async () => {
  const { c } = setup();
  const s = await c.startSession(input);
  await Promise.all([c.stopSession(s.id), c.stopSession(s.id)]);
  assert.equal(c.getSession(s.id)?.status, "interrupted");
});
test("controller persists settings and marks running state interrupted after restart", async () => {
  const { c, root } = setup();
  c.setSettings({ botName: "Notes" });
  await c.startSession(input);
  const restored = new Controller(root, () => {
    throw Error("must not respawn");
  });
  assert.equal(restored.list()[0].status, "interrupted");
  assert.equal(restored.settings().botName, "Notes");
  await c.stopSession(c.list()[0].id);
});
test("controller reports failed worker errors", async () => {
  const { c, workers } = setup();
  const s = await c.startSession(input);
  workers[0].emit("message", { type: "status", status: "recording" });
  assert.equal(c.getSession(s.id)?.status, "recording");
  workers[0].emit("message", {
    type: "done",
    files: [],
    error: "Audio unavailable",
  });
  workers[0].emit("exit", 1, null);
  assert.equal(c.getSession(s.id)?.status, "failed");
  assert.equal(c.getSession(s.id)?.error, "Audio unavailable");
});
test("controller rejects unsupported links and empty names", async () => {
  const { c } = setup();
  for (const meetingUrl of [
    "http://zoom.us/j/12345678901",
    "https://zoom.us.evil.test/j/12345678901",
    "https://localhost/j/12345678901",
    "https://zoom.us/",
  ])
    await assert.rejects(() => c.startSession({ ...input, meetingUrl }));
  await assert.rejects(() => c.startSession({ ...input, botName: " " }));
});

test("recording mode defaults to video, persists, and reaches the worker", async () => {
  const { c, root, workers } = setup();
  assert.equal(c.settings().recordingMode, "video");
  c.setSettings({ botName: "Notes", recordingMode: "screenshots" });
  const restored = new Controller(root, () => { throw Error("unused"); });
  assert.equal(restored.settings().recordingMode, "screenshots");
  let sent: any;
  const originalSpawn = (c as any).spawnWorker;
  (c as any).spawnWorker = (dir: string) => {
    const worker = originalSpawn(dir);
    const send = worker.send;
    worker.send = (m: any) => { if (m.type === "start") sent = m; return send(m); };
    return worker;
  };
  const session = await c.startSession(input);
  assert.equal(session.recordingMode, "screenshots");
  assert.equal(sent.input.recordingMode, "screenshots");
  c.setSettings({ botName: "Notes", recordingMode: "video" });
  assert.equal(c.getSession(session.id)?.recordingMode, "screenshots");
  await c.stopSession(session.id);
});
test("invalid recording modes are rejected", async () => {
  const { c } = setup();
  assert.throws(() => c.setSettings({ botName: "Notes", recordingMode: "bad" } as any));
  await assert.rejects(() => c.startSession({ ...input, recordingMode: "bad" } as any));
});

test("audio-only mode persists and reaches the recording worker", async () => {
  const { c, root, workers } = setup();
  c.setSettings({ botName: "Notes", recordingMode: "audio" });
  const restored = new Controller(root, () => { throw Error("unused"); });
  assert.equal(restored.settings().recordingMode, "audio");
  let sent: any;
  const spawn = (c as any).spawnWorker;
  (c as any).spawnWorker = (dir: string) => {
    const worker = spawn(dir);
    const send = worker.send;
    worker.send = (message: any) => {
      if (message.type === "start") sent = message;
      return send(message);
    };
    return worker;
  };
  const session = await c.startSession(input);
  assert.equal(session.recordingMode, "audio");
  assert.equal(sent.input.recordingMode, "audio");
  workers[0].emit("message", { type: "status", status: "recording" });
  workers[0].emit("message", { type: "done", files: [{
    id: "audio", name: "audio.webm", kind: "audio", status: "ready",
    startedAtMs: 0, endedAtMs: 1000, bytes: 100,
  }] });
  workers[0].emit("exit", 0, null);
  assert.equal(c.getSession(session.id)?.status, "completed");
  assert.deepEqual(c.getSession(session.id)?.files.map(f => f.kind), ["audio"]);
});

test("named meetings snapshot their name into metadata and a readable folder while keeping UUID identity", async () => {
  const { c, root, workers } = setup();
  const session = await c.startSession({ ...input, meetingName: "PIM Daily" });
  assert.equal(session.meetingName, "PIM Daily");
  assert.match(session.id, /^[a-f0-9-]{36}$/);
  const folder = join(root, "recordings", "PIM_Daily_" + session.id);
  assert.equal(JSON.parse(readFileSync(join(folder, "session.json"), "utf8")).meetingName, "PIM Daily");
  workers[0].emit("message", { type: "status", status: "recording" });
  assert.equal(JSON.parse(readFileSync(join(folder, "session.json"), "utf8")).status, "recording");
  workers[0].emit("message", { type: "done", files: [] });
  workers[0].emit("exit", 0, null);
  const restored = new Controller(root, () => { throw Error("unused"); });
  assert.equal(restored.getSession(session.id)?.meetingName, "PIM Daily");
  restored.deleteSession(session.id);
  assert.equal(existsSync(folder), false);
});

test("manual meetings default to English Meeting in metadata and folder", async () => {
  const { c, root } = setup();
  const session = await c.startSession(input);
  assert.equal(session.meetingName, "Meeting");
  assert.ok(existsSync(join(root, "recordings", "Meeting_" + session.id, "session.json")));
  await c.stopSession(session.id);
});

test("meeting folders sanitize path characters and stay below filesystem name limits", async () => {
  for (const name of ["../Daily/Team: Sync\\Meeting", "Ежедневная встреча", "漢".repeat(100), "///"]) {
    const { c, root } = setup();
    const session = await c.startSession({ ...input, meetingName: name });
    const folders = readdirSync(join(root, "recordings"));
    assert.equal(folders.length, 1);
    assert.equal(folders[0].includes(".."), false);
    assert.ok(Buffer.byteLength(folders[0]) <= 255);
    assert.equal(JSON.parse(readFileSync(join(root, "recordings", folders[0], "session.json"), "utf8")).meetingName, name);
    await c.stopSession(session.id);
  }
});

test("legacy UUID folders stay readable, receive the Meeting fallback and can still be deleted", () => {
  const { root } = setup();
  const id = "legacy-session";
  const dir = join(root, "recordings", id);
  mkdirSync(dir);
  writeFileSync(join(dir, "session.json"), JSON.stringify({ id, botName: "Notes", createdAt: "2026", status: "recording", files: [] }));
  const restored = new Controller(root, () => { throw Error("unused"); });
  assert.equal(restored.getSession(id)?.meetingName, "Meeting");
  assert.equal(JSON.parse(readFileSync(join(dir, "session.json"), "utf8")).status, "interrupted");
  restored.deleteSession(id);
  assert.equal(existsSync(dir), false);
});

test("attempt history persists redacted errors and retry delay holds the single active slot", async () => {
  const { c, root, workers } = setup();
  const s = await c.startSession(input);
  workers[0].emit("message", { type: "attempts", attempts: [
    { number: 1, startedAt: "2026-10-29T06:40:00.000Z", endedAt: "2026-10-29T06:40:10.000Z", outcome: "failed", error: "net::ERR_RESET https://zoom.us/?pwd=secret Bearer private" },
  ], nextRetryAt: "2026-10-29T06:40:20.000Z" });
  const current = c.getSession(s.id)!;
  assert.equal(current.status, "retrying");
  assert.equal(current.nextRetryAt, "2026-10-29T06:40:20.000Z");
  assert.equal(current.attempts?.length, 1);
  assert.match(current.attempts![0].error!, /pwd=\[redacted\]/);
  const disk = readFileSync(join(c.getSessionDirectory(s.id), "session.json"), "utf8");
  assert.equal(disk.includes("secret"), false);
  assert.equal(disk.includes("private"), false);
  await assert.rejects(c.startSession(input), { status: 409, conflictCode: "meeting_active" });
  const restarted = new Controller(root, () => { throw Error("no auto rejoin"); });
  assert.equal(restarted.getSession(s.id)?.status, "interrupted");
  assert.equal(restarted.getSession(s.id)?.attempts?.[0].outcome, "failed");
  assert.equal(restarted.getSession(s.id)?.nextRetryAt, undefined);
  await c.stopSession(s.id);
});
test("success clears current errors and retry time but keeps earlier failures", async () => {
  const { c, workers } = setup(); const s = await c.startSession(input);
  workers[0].emit("message", { type: "status", status: "joining", detail: "zoom_requires_rtms" });
  workers[0].emit("message", { type: "attempts", attempts: [
    { number: 1, startedAt: s.createdAt, endedAt: s.createdAt, outcome: "failed", error: "zoom_requires_rtms" },
    { number: 2, startedAt: s.createdAt, endedAt: s.createdAt, outcome: "connected" },
  ] });
  assert.equal(c.getSession(s.id)?.error, undefined);
  assert.equal(c.getSession(s.id)?.nextRetryAt, undefined);
  workers[0].emit("message", { type: "status", status: "recording" });
  assert.equal(c.getSession(s.id)?.status, "recording");
  assert.equal(c.getSession(s.id)?.attempts?.[0].error, "zoom_requires_rtms");
  workers[0].emit("message", { type: "done", files: [] }); workers[0].emit("exit", 0);
  assert.equal(c.getSession(s.id)?.status, "completed");
  assert.equal(c.getSession(s.id)?.attempts?.length, 2);
});
test("stop during retry delay cannot be overwritten by late connection events", async () => {
  const { c, workers } = setup(); const s = await c.startSession(input);
  const attempts = [{ number: 1, startedAt: s.createdAt, endedAt: s.createdAt, outcome: "failed", error: "net::ERR_RESET" }];
  workers[0].emit("message", { type: "attempts", attempts, nextRetryAt: "2026-10-29T06:40:20.000Z" });
  const stopping = c.stopSession(s.id);
  workers[0].emit("message", { type: "attempts", attempts, nextRetryAt: "2026-10-29T06:40:20.000Z" });
  assert.equal(c.getSession(s.id)?.status, "stopping");
  assert.equal(c.getSession(s.id)?.nextRetryAt, undefined);
  workers[0].emit("message", { type: "done", files: [] });
  await stopping;
  assert.equal(c.getSession(s.id)?.status, "interrupted");
  assert.match(c.getSession(s.id)?.error ?? "", /before recording/i);
  assert.equal(c.getSession(s.id)?.attempts?.[0].outcome, "failed");
  assert.equal(c.getSession(s.id)?.nextRetryAt, undefined);
});
test("invalid or excessive attempt snapshots cannot corrupt stored history", async () => {
  const { c, workers } = setup(); const s = await c.startSession(input);
  for (const attempts of [null, [{}], [{ number: 1, startedAt: "invalid", outcome: "connected" }], Array(5).fill({ number: 1, startedAt: s.createdAt, outcome: "failed" })])
    workers[0].emit("message", { type: "attempts", attempts });
  assert.deepEqual(c.getSession(s.id)?.attempts, []);
  await c.stopSession(s.id);
});
for (const event of ["exit", "error"]) test(`worker ${event} finalizes an unfinished connection attempt`, async () => {
  const { c, workers, root } = setup(); const s = await c.startSession(input);
  workers[0].emit("message", { type: "attempts", attempts: [{ number: 1, startedAt: s.createdAt, outcome: "connecting" }] });
  workers[0].emit(event, event === "error" ? Error("worker failed") : 1);
  const current = c.getSession(s.id)!;
  assert.equal(current.attempts?.[0].outcome, "failed");
  assert.ok(current.attempts?.[0].endedAt);
  assert.match(current.attempts?.[0].error || "", /worker/i);
  const restored = new Controller(root, () => { throw Error("must not rejoin"); });
  assert.equal(restored.getSession(s.id)?.attempts?.[0].outcome, "failed");
});

test('recordings persist resolved summary instructions without changing previous snapshots', async () => {
 const {c,root}=setup();
 const prompt='  Summary\nРешения и следующие шаги  ';
 const first=await c.startSession({...input,summaryPrompt:prompt});
 const snapshot=JSON.parse(readFileSync(join(c.getSessionDirectory(first.id),'session.json'),'utf8'));
 assert.equal(snapshot.summaryPrompt,prompt);assert.equal(snapshot.summaryPromptSource,'custom');
 await c.stopSession(first.id);
 const second=await c.startSession({...input,summaryPrompt:''});
 const defaultSnapshot=JSON.parse(readFileSync(join(c.getSessionDirectory(second.id),'session.json'),'utf8'));
 assert.equal(defaultSnapshot.summaryPromptSource,'default');assert.match(defaultSnapshot.summaryPrompt,/Action items/);
 assert.equal(c.getSession(first.id)?.summaryPrompt,prompt);
 const restored=new Controller(root,()=>{throw Error('no worker expected')});
 assert.equal(restored.getSession(first.id)?.summaryPrompt,prompt);
 await c.stopSession(second.id);
});
