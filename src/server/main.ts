import { ownDirectory, OwnershipError } from "../infrastructure/storage/ownership";
import { ConfigurationLoadError } from "../core/configuration-load";
import { recordingSpaceConfig } from "./recording-space-config";
import { installShutdown } from './shutdown';
import { Projects } from '../core/projects/projects';
import { composeServices, meetingAccounts } from "./composition";
import { spawnMeetingWorker } from "../worker/launch";
import { join } from "node:path";
import { lstatSync, mkdirSync } from "node:fs";
import { Controller, readRecordingSettings } from "../core/meetings/controller";
import { createApp } from "./app";
import { ZoomConnection } from "../providers/meeting/zoom/connection";
import { Scheduler, readSchedules } from "../core/scheduling/schedules";
import { accessConfig } from './access';

process.umask(0o077);
function readConfiguration(root: string) {
  const errors: string[] = [];
  function check<T>(read: (root: string) => T) {
    try { return read(root); }
    catch (error) {
      if (!(error instanceof ConfigurationLoadError)) throw error;
      errors.push(error.message);
    }
  }
  const settings = check(readRecordingSettings);
  const schedules = check(readSchedules);
  const readOnly = errors.length ? errors.join(" ") : undefined;
  return { settings, schedules, readOnly };
}

function start() {
  const { host, password, publicOrigin } = accessConfig(process.env);
  const root = process.env.DATA_DIR || join(process.cwd(), "data");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dataLock = ownDirectory(root);
  const recordings = join(root, "recordings");
  const locks = [dataLock];
  const existing = lstatSync(recordings, { throwIfNoEntry: false });
  if (existing) locks.push(ownDirectory(recordings));
  const { settings, schedules, readOnly } = readConfiguration(root);
  if (readOnly) console.error(readOnly);
  if (!existing && !readOnly) {
    mkdirSync(recordings, { mode: 0o700 });
    locks.push(ownDirectory(recordings));
  }
  const projects = new Projects(root);
  const controller = new Controller(root, dir => spawnMeetingWorker(dir, locks), () => meetingAccounts(root), undefined, projects,
    { policy: recordingSpaceConfig(process.env), settings, readOnly });
  const scheduler = readOnly ? undefined : new Scheduler(root, controller, undefined, schedules);
  const zoom = new ZoomConnection(root);
  const services = composeServices(controller, {
    zoom,
    whisperOrigin: process.env.WHISPER_SERVER_URL,
    gigaamOrigin: process.env.GIGAAM_SERVER_URL,
    schedules: () => scheduler?.list() ?? [],
  });
  const server = createApp(controller, {
    password,
    publicOrigin,
    publicDir: join(process.cwd(), "public"),
    scheduler,
    zoom,
    services,
  });
  installShutdown(controller, scheduler, services, server);
  server.listen(Number(process.env.PORT || 8088), host, () => {
    if (services.stopping.aborted) return;
    scheduler?.start();
    if (!readOnly) services.storageSettings.start();
    const address = server.address();
    if (address && typeof address !== "string") console.log("Meeting Assistant listening on port " + address.port);
  });
}

try { start(); }
catch (error) {
  if (!(error instanceof ConfigurationLoadError || error instanceof OwnershipError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
