import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler, nextOccurrence } from "../src/core/scheduling/schedules";
import { AppError } from "../src/core/meetings/types";

const rule = { name: "Daily", meetingUrl: "https://zoom.us/j/12345678901?pwd=private",
  weekdays: [1, 2, 4, 5], time: "10:00", timeZone: "Europe/Moscow", recordingMode: "audio" as const };
function setup(launch?: (input: any) => Promise<{ id: string }>) {
  const root = mkdtempSync(join(tmpdir(), "ea-schedule-"));
  let clock = new Date("2026-10-26T06:59:00Z");
  const calls: any[] = [];
  const controller = {
    settings: () => ({ botName: "Notes", recordingMode: "video" as const }),
    startSession: async (input: any) => { calls.push(input); return launch ? launch(input) : { id: "session-1" }; },
  };
  const scheduler = new Scheduler(root, controller, () => clock);
  return { root, scheduler, controller, calls, setTime: (time: string) => { clock = new Date(time); }, now: () => clock };
}

test("next occurrence respects selected weekdays, wall time and zone, independently of server zone", () => {
  assert.equal(nextOccurrence(rule, new Date("2026-10-26T06:59:00Z")), "2026-10-26T07:00:00.000Z");
  assert.equal(nextOccurrence(rule, new Date("2026-10-27T07:00:00Z")), "2026-10-29T07:00:00.000Z");
  assert.equal(nextOccurrence({ ...rule, weekdays: [7], time: "00:05", timeZone: "Asia/Tokyo" }, new Date("2026-10-24T14:00:00Z")), "2026-10-24T15:05:00.000Z");
});

test("DST gaps are skipped and ambiguous local times occur only once per local date", () => {
  const dst = { ...rule, weekdays: [7], time: "02:30", timeZone: "America/New_York" };
  assert.equal(nextOccurrence(dst, new Date("2026-03-08T00:00:00Z")), "2026-03-15T06:30:00.000Z");
  const ambiguous = { ...dst, time: "01:30" };
  assert.equal(nextOccurrence(ambiguous, new Date("2026-11-01T00:00:00Z")), "2026-11-01T05:30:00.000Z");
  assert.equal(nextOccurrence(ambiguous, new Date("2026-11-01T05:31:00Z")), "2026-11-08T06:30:00.000Z");
});

test("rules validate inputs, persist edits, pause and delete without exposing mutable state", () => {
  const a = setup();
  for (const patch of [{ weekdays: [] }, { weekdays: [0] }, { weekdays: [8] }, { weekdays: [1.5] },
    { time: "24:00" }, { time: "9:00" }, { timeZone: "Unknown/Zone" }, { meetingUrl: "https://evil.test" },
    { name: " " }, { recordingMode: "bad" }, { enabled: "yes" }]) {
    assert.throws(() => a.scheduler.create({ ...rule, ...patch } as any), (e: any) => e.status === 400);
  }
  const created = a.scheduler.create(rule);
  assert.equal(created.nextRunAt, "2026-10-26T07:00:00.000Z");
  created.weekdays.push(3);
  assert.deepEqual(a.scheduler.list()[0].weekdays, [1, 2, 4, 5]);
  a.scheduler.update(created.id, { enabled: false });
  const restored = new Scheduler(a.root, a.controller, a.now);
  assert.equal(restored.list()[0].enabled, false);
  assert.equal(restored.list()[0].nextRunAt, undefined);
  a.setTime("2026-10-26T08:00:00Z");
  const resumed = restored.update(created.id, { enabled: true, name: "New daily" });
  assert.equal(resumed.nextRunAt, "2026-10-27T07:00:00.000Z");
  restored.delete(created.id);
  assert.equal(new Scheduler(a.root, a.controller, a.now).list().length, 0);
  assert.throws(() => restored.update(created.id, {}), (e: any) => e.status === 404);
});

test("due rules launch once, preserving URL/mode and recording the session ID across restarts", async () => {
  const a = setup();
  a.scheduler.create(rule);
  a.setTime("2026-10-26T07:00:10Z");
  await a.scheduler.tick();
  await a.scheduler.tick();
  const restored = new Scheduler(a.root, a.controller, a.now);
  await restored.tick();
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].meetingUrl, rule.meetingUrl);
  assert.equal(a.calls[0].recordingMode, "audio");
  assert.equal(a.calls[0].botName, "Engineering Assistant");
  assert.equal(a.calls[0].meetingName, "Daily");
  assert.equal(restored.list()[0].lastRun?.status, "started");
  assert.equal(restored.list()[0].lastRun?.sessionId, "session-1");
  assert.equal(restored.list()[0].nextRunAt, "2026-10-27T07:00:00.000Z");
});

test("busy meetings are skipped without retry and overdue launches are marked missed", async () => {
  const a = setup(async () => { throw new AppError(409, "busy", "meeting_active"); });
  a.scheduler.create(rule);
  a.setTime("2026-10-26T07:00:20Z");
  await a.scheduler.tick();
  assert.equal(a.scheduler.list()[0].lastRun?.status, "skipped");
  assert.match(a.scheduler.list()[0].lastRun!.reason!, /another meeting/i);
  await a.scheduler.tick();
  assert.equal(a.calls.length, 1);
  a.setTime("2026-10-27T07:01:00Z");
  await a.scheduler.tick();
  assert.equal(a.calls.length, 1);
  assert.match(a.scheduler.list()[0].lastRun!.reason!, /missed/i);
});

test("concurrent ticks and restart during an in-flight launch cannot start the same occurrence twice", async () => {
  let release!: () => void;
  const a = setup(async () => { await new Promise<void>(r => { release = r; }); return { id: "pending" }; });
  a.scheduler.create(rule);
  a.setTime("2026-10-26T07:00:10Z");
  const pending = a.scheduler.tick();
  const concurrent = a.scheduler.tick();
  await new Scheduler(a.root, a.controller, a.now).tick();
  assert.equal(a.calls.length, 1);
  release();
  await Promise.all([pending, concurrent]);
});

test("paused rules never launch and failed starts do not leak private links in status", async () => {
  const a = setup(async () => { throw Error(rule.meetingUrl); });
  const paused = a.scheduler.create({ ...rule, enabled: false });
  a.scheduler.create(rule);
  a.setTime("2026-10-26T07:00:10Z");
  await a.scheduler.tick();
  assert.equal(a.calls.length, 1);
  const rows = a.scheduler.list();
  assert.equal(rows.find(r => r.id === paused.id)?.lastRun, undefined);
  assert.equal(rows.find(r => r.id !== paused.id)?.lastRun?.status, "failed");
  assert.equal(JSON.stringify(rows.map(r => r.lastRun)).includes("private"), false);
});

test("a failed occurrence claim does not launch or advance the rule and the next tick can retry", async t => {
  const a = setup();
  a.scheduler.create(rule);
  a.setTime("2026-10-26T07:00:10Z");
  const fault = t.mock.method(fs, 'renameSync', () => { throw Error('disk full'); });
  await assert.rejects(a.scheduler.tick());
  assert.equal(a.calls.length, 0);
  assert.equal(a.scheduler.list()[0].nextRunAt, "2026-10-26T07:00:00.000Z");
  assert.equal(a.scheduler.list()[0].lastRun, undefined);
  assert.deepEqual(fs.readdirSync(a.root), ['schedules.json']);
  fault.mock.restore();
  await a.scheduler.tick();
  assert.equal(a.calls.length, 1);
  assert.equal(a.scheduler.list()[0].lastRun?.status, "started");
});


test("schedule bot names are validated, trimmed, persisted and used at launch", async () => {
  const a = setup();
  for (const botName of ["", "   ", "x".repeat(101), null, 123]) {
    assert.throws(() => a.scheduler.create({ ...rule, botName } as any), (e: any) => e.status === 400);
  }
  const created = a.scheduler.create({ ...rule, botName: "  Daily assistant  " });
  assert.equal(created.botName, "Daily assistant");
  a.scheduler.update(created.id, { botName: "Team assistant" });
  const restored = new Scheduler(a.root, a.controller, a.now);
  assert.equal(restored.list()[0].botName, "Team assistant");
  a.setTime("2026-10-26T07:00:10Z");
  await restored.tick();
  assert.equal(a.calls[0].botName, "Team assistant");
});

test("old schedules without a bot name load with Engineering Assistant", async () => {
  const a = setup();
  const created = a.scheduler.create(rule);
  assert.equal(created.botName, "Engineering Assistant");
  const file = join(a.root, "schedules.json");
  const rows = JSON.parse(readFileSync(file, "utf8"));
  delete rows[0].botName;
  writeFileSync(file, JSON.stringify(rows));
  const restored = new Scheduler(a.root, a.controller, a.now);
  assert.equal(restored.list()[0].botName, "Engineering Assistant");
  a.setTime("2026-10-26T07:00:10Z");
  await restored.tick();
  assert.equal(a.calls[0].botName, "Engineering Assistant");
});

test('schedule summary prompts persist unchanged, validate limits and only affect future launches', async () => {
 const a=setup();
 const prompt='  Итоги встречи\nDecisions and action items <team>  ';
 const created=a.scheduler.create({...rule,summaryPrompt:prompt});
 assert.equal(created.summaryPrompt,prompt);
 const restored=new Scheduler(a.root,a.controller,a.now);
 assert.equal(restored.list()[0].summaryPrompt,prompt);
 for(const summaryPrompt of [null,42,{},'x'.repeat(8001)])assert.throws(()=>restored.update(created.id,{summaryPrompt} as any),(e:any)=>e.status===400);
 assert.equal(restored.list()[0].summaryPrompt,prompt);
 a.setTime('2026-10-26T07:00:10Z');await restored.tick();
 assert.equal(a.calls[0].summaryPrompt,prompt);
 restored.update(created.id,{summaryPrompt:'Updated instructions'});
 assert.equal(a.calls[0].summaryPrompt,prompt);
 a.setTime('2026-10-27T07:00:10Z');await restored.tick();
 assert.equal(a.calls[1].summaryPrompt,'Updated instructions');
 restored.update(created.id,{summaryPrompt:'  \n '});
 assert.equal(restored.list()[0].summaryPrompt,'');
});
test('old schedules without summary instructions use the default path', async () => {
 const a=setup();a.scheduler.create(rule);
 const rows=JSON.parse(readFileSync(join(a.root,'schedules.json'),'utf8'));delete rows[0].summaryPrompt;
 writeFileSync(join(a.root,'schedules.json'),JSON.stringify(rows));
 const restored=new Scheduler(a.root,a.controller,a.now);
 assert.equal(restored.list()[0].summaryPrompt,'');
 a.setTime('2026-10-26T07:00:10Z');await restored.tick();assert.equal(a.calls[0].summaryPrompt,'');
});

test('scheduled launches carry stable schedule identity and restore legacy identity from launch history',async()=>{
 const root=mkdtempSync(join(tmpdir(),'schedule-identity-'));let seenId:string|undefined;const links:any[]=[];
 const controller={settings:()=>({botName:'Notes'}),startSession:async(_input:any,scheduleId?:string)=>{seenId=scheduleId;return{id:'old-session'};},associateSchedule:(id:string,scheduleId:string)=>links.push({id,scheduleId})};
 const scheduler=new Scheduler(root,controller,()=>new Date('2026-10-26T06:59:00Z'));const scheduled=scheduler.create(rule);
 const restored=new Scheduler(root,controller,()=>new Date('2026-10-26T07:00:10Z'));await restored.tick();assert.equal(seenId,scheduled.id);
 new Scheduler(root,controller);assert.deepEqual(links,[{id:'old-session',scheduleId:scheduled.id}]);
});

test('shared prompt editor refuses stale updates without overwriting concurrent schedule changes',()=>{
 const a=setup(),created=a.scheduler.create({...rule,summaryPrompt:'Original'});
 a.scheduler.update(created.id,{summaryPrompt:'Changed elsewhere'});
 assert.throws(()=>a.scheduler.update(created.id,{summaryPrompt:'My draft',expectedSummaryPrompt:'Original'} as any),(e:any)=>e.status===409);
 assert.equal(a.scheduler.list()[0].summaryPrompt,'Changed elsewhere');
 const updated=a.scheduler.update(created.id,{summaryPrompt:'My draft',expectedSummaryPrompt:'Changed elsewhere'} as any);
 assert.equal(updated.summaryPrompt,'My draft');assert.equal(updated.name,rule.name);
 assert.throws(()=>a.scheduler.update(created.id,{summaryPrompt:'Other',expectedSummaryPrompt:42} as any),(e:any)=>e.status===400);
});

test("D11 a sign-in conflict fails the scheduled launch safely without retry", async () => {
  const a = setup(async () => { throw new AppError(409, "Zoom sign-in required. private@example.com"); });
  a.scheduler.create(rule);
  a.setTime("2026-10-26T07:00:20Z");
  await a.scheduler.tick();
  await a.scheduler.tick();
  const run = a.scheduler.list()[0].lastRun!;
  assert.equal(run.status, "failed");
  assert.match(run.reason!, /Zoom.*credentials/i);
  assert.doesNotMatch(run.reason!, /private|another meeting/i);
  assert.equal(a.calls.length, 1);
});

test('R07 a pre-existing fixed temporary link is never followed or replaced', () => {
  const a = setup();
  const target = join(a.root, 'sentinel');
  writeFileSync(target, 'protected');
  fs.symlinkSync(target, join(a.root, 'schedules.json.tmp'));
  a.scheduler.create(rule);
  assert.equal(readFileSync(target, 'utf8'), 'protected');
  assert.ok(fs.lstatSync(join(a.root, 'schedules.json.tmp')).isSymbolicLink());
});

test('R07 after rename a failed directory sync prevents launch and keeps the advanced claim', async t => {
  const a = setup();
  a.scheduler.create(rule);
  a.setTime('2026-10-26T07:00:10Z');
  const sync = fs.fsyncSync;
  const fault = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('sync failure');
    sync(fd);
  });
  await assert.rejects(a.scheduler.tick());
  fault.mock.restore();
  await a.scheduler.tick();
  await new Scheduler(a.root, a.controller, a.now).tick();
  assert.equal(a.calls.length, 0);
  assert.equal(a.scheduler.list()[0].nextRunAt, JSON.parse(readFileSync(join(a.root, 'schedules.json'), 'utf8'))[0].nextRunAt);
});

test('R07 corrupt nextRunAt cannot turn into an immediately due meeting', async () => {
  const a = setup();
  const saved = a.scheduler.create(rule);
  const bytes = JSON.stringify([{ ...saved, nextRunAt: 'not a date' }]);
  const path = join(a.root, 'schedules.json');
  writeFileSync(path, bytes);
  await new Scheduler(a.root, a.controller, a.now).tick();
  assert.equal(a.calls.length, 0);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

test('operation defaults persist independently, omit secrets and do not enable automation', () => {
  const a = setup();
  const summaryModel = { provider: 'openai', model: 'gpt-5-mini', effort: 'high' };
  const issueInsightsModel = { provider: 'zai', model: 'custom/model:latest' };
  for (const models of [{}, { summaryModel }, { issueInsightsModel }, { summaryModel, issueInsightsModel }]) {
    const item = a.scheduler.create({ ...rule, ...models });
    const restored = new Scheduler(a.root, a.controller, a.now).list().find(r => r.id === item.id)!;
    assert.deepEqual(restored.summaryModel, models.summaryModel);
    assert.deepEqual(restored.issueInsightsModel, models.issueInsightsModel);
    assert.equal(restored.automation, undefined);
    assert.deepEqual(a.scheduler.update(item.id, { summaryModel: null }).issueInsightsModel, models.issueInsightsModel);
  }
  for (const key of ['summaryModel', 'issueInsightsModel']) {
    assert.throws(() => a.scheduler.create({ ...rule, [key]: { ...summaryModel, apiKey: 'fixture-secret' } }));
  }
  assert.doesNotMatch(readFileSync(join(a.root, 'schedules.json'), 'utf8'), /fixture-secret|apiKey/);
});
