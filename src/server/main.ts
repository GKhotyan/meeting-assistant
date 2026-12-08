import { Projects } from '../core/projects/projects';
import { composeServices, meetingAccounts } from "./composition";
import { fork } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, openSync, closeSync } from "node:fs";
import { Controller } from "../core/meetings/controller";
import { createApp } from "./app";
import { ZoomConnection } from "../providers/meeting/zoom/connection";
import { Scheduler } from "../core/scheduling/schedules";
const root = process.env.DATA_DIR || join(process.cwd(), "data");
mkdirSync(root, { recursive: true });
const host = process.env.HOST || "127.0.0.1";
if (process.env.ACCESS_MODE === "server" && !process.env.APP_PASSWORD)
  throw Error("Server mode requires APP_PASSWORD");
const projects = new Projects(root);
const controller = new Controller(root, (dir) => {
  const log = openSync(join(dir, "worker.log"), "a", 0o600);
  try {
    return fork(join(__dirname, "../worker/main.js"), [], {
      stdio: ["ignore", log, log, "ipc"],
      env: { ...process.env },
    });
  } finally {
    closeSync(log);
  }
}, () => meetingAccounts(root), undefined, projects);
const scheduler = new Scheduler(root, controller);
const zoom = new ZoomConnection(root);
const services=composeServices(controller,{
  zoom,
  whisperOrigin: process.env.WHISPER_SERVER_URL,
  gigaamOrigin: process.env.GIGAAM_SERVER_URL,
  schedules: () => scheduler.list(),
  storageAnalyzerOrigin: process.env.STORAGE_ANALYZER_ORIGIN,
});
const server = createApp(controller, {
  password: process.env.APP_PASSWORD,
  publicOrigin: process.env.PUBLIC_ORIGIN,
  publicDir: join(process.cwd(), "public"),
  scheduler,
  zoom,
  services,
});
server.listen(Number(process.env.PORT || 8088), host, () => {
  scheduler.start();
  services.storageSettings.start();
  console.log(
    "Meeting Assistant listening on port " + (process.env.PORT || 8088),
  );
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  services.storageSettings.close();
  services.automation.close();
  server.close();
  await zoom.close();
  await scheduler.stop();
  await controller.shutdown();
  await services.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
