import { applyMeetingName } from "../providers/meeting/zoom/meeting-name";
import { connectWithRetries } from "./connect";
import { maximizeZoomWindow } from "./window";
import { watchBrowser } from "./lifecycle";
import { readZoomParticipantCount, watchEmptyMeeting } from "./empty-meeting";
import { launchZoomBrowser } from "./browser";
import { ZoomSettings, RecoveryAccount, ZoomState } from '../infrastructure/settings/zoom-settings';
import { recoverZoomSession } from '../providers/meeting/zoom/recovery';

import type { BrowserContext, Page } from "playwright";
import { joinZoomMeeting } from "../../third-party/vexa/join/zoom/join";
import { waitForZoomMeetingAdmission } from "../../third-party/vexa/join/zoom/admission";
import {
  leaveZoomMeeting,
  dismissZoomPopups,
} from "../../third-party/vexa/join/zoom/leave";
import { startZoomRemovalMonitor } from "../../third-party/vexa/join/zoom/removal";
import { setHooks } from "../../third-party/vexa/join/_host";
import { createAudioRecorder } from "./audio";
import { captureMeetingScreenshot } from "./share-capture";
import { recordScreenshots } from "../core/recording/screenshots";
import { checkRecordingSpace, recordingSpaceInterval, recordingStorageFault, type RecordingSpacePolicy } from "../core/recording/space";
import { recordScreen } from "../core/recording/writer";
import { RecordingFile, StartInput } from "../core/meetings/types";
import { ffmpegEnvironment } from "../infrastructure/recording-environment";
import { redact } from "../infrastructure/security/redact";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
process.umask(0o077);
// IPC occupies fd 3. Preserve both directory locks in every media writer.
const storageLocks = process.argv[2] === '--storage-locks' ? [4, 5] : [];

let page: Page | undefined,
  context: BrowserContext | undefined,
  audio: Awaited<ReturnType<typeof createAudioRecorder>> | undefined,
  screen: Awaited<ReturnType<typeof recordScreen>> | undefined;
let screenshots: Awaited<ReturnType<typeof recordScreenshots>> | undefined;
let stopping: Promise<void> | undefined,
  started = false,
  stopRequested = false,
  removeMonitor: (() => void) | undefined,
  popupTimer: ReturnType<typeof setInterval> | undefined;
let spaceTimer: ReturnType<typeof setInterval> | undefined;
let captureTask: Promise<void> | undefined;
let detachBrowser: (() => void) | undefined;
let emptyMeetingMonitor: ReturnType<typeof watchEmptyMeeting> | undefined;
let closeBrowser: (() => Promise<void>) | undefined;
const connectionAbort = new AbortController();
let connectionTask: Promise<Awaited<ReturnType<typeof launchZoomBrowser>>> | undefined;
let config: any;
let sessionDir: string;
let spacePolicy: RecordingSpacePolicy | undefined;
let fault: string | undefined;
let files: RecordingFile[] = [];
const send = (m: unknown) => {
  if (process.connected) process.send?.(m);
};
async function saveDiagnostic(filename: string, frame: Buffer) {
  await writeFile(join(sessionDir, filename), frame, { mode: 0o600, flag: "wx" });
  console.log(`Diagnostic screenshot saved to ${filename}`);
}
async function captureDiagnostic(page: Page, filename: string) {
  if (page.isClosed()) return;
  try {
    const frame = await page.screenshot({ type: "png", timeout: 5000 });
    await saveDiagnostic(filename, frame);
  } catch {
    console.log(`Diagnostic screenshot unavailable: ${filename}`);
  }
}
function persistRecovery(account: RecoveryAccount, zoomState?: ZoomState): Promise<boolean> {
  const signal = connectionAbort.signal;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); process.off('message', reply); signal.removeEventListener('abort', aborted); };
    const reply = (m: any) => { if (m?.type === 'zoom_recovery_saved') { cleanup(); resolve(m.saved === true); } };
    const aborted = () => { cleanup(); reject(new DOMException('Connection stopped', 'AbortError')); };
    const timer = setTimeout(() => { cleanup(); reject(Error('Zoom session could not be saved.')); }, 10000);
    process.on('message', reply);
    signal.addEventListener('abort', aborted, { once: true });
    send({ type: 'zoom_recovery_result', revision: account.revision, zoomState });
  });
}
async function stop(error?: string) {
  stopRequested = true;
  connectionAbort.abort();
  if (error) fault ??= redact(error);
  if (stopping) return stopping;
  return (stopping = (async () => {
    send({ type: "status", status: "stopping" });
    detachBrowser?.();
    removeMonitor?.();
    emptyMeetingMonitor?.stop();
    clearInterval(popupTimer);
    clearInterval(spaceTimer);
    const watchdog = setTimeout(() => process.exit(1), 45000);
    watchdog.unref();
    // Await launch/admission cleanup before finalizing or exiting the worker.
    await connectionTask?.catch(() => {});
    await captureTask?.catch(() => {});
    const retainFault = (error: unknown) => { fault ??= redact(recordingStorageFault(error)); };
    // Finish incoming writes before allocating the audio remux workspace.
    const otherCapturesStopped = Promise.all([
      screen?.stop().then(file => { files.push(file); }).catch(retainFault),
      screenshots?.stop().then(images => { files.push(...images); }).catch(retainFault),
    ]);
    await Promise.all([
      otherCapturesStopped,
      audio?.stop(otherCapturesStopped).then(file => { files.unshift(file); }).catch(retainFault),
    ]);
    if (fault && page) {
      try {
        checkRecordingSpace(sessionDir, audio?.chunkBytes, false, undefined, spacePolicy);
        await captureDiagnostic(page, "recording-error.png");
      } catch { /* Leave the remaining space for recovery. */ }
    }
    try {
      if (page && !page.isClosed())
        await leaveZoomMeeting(page, config, "manual_leave");
    } catch (e) {
      console.error("Leave:", redact(String(e)));
    }
    await closeBrowser?.().catch(() => {});
    clearTimeout(watchdog);
    const message = { type: "done", files, error: fault };
    if (process.connected)
      process.send?.(message, undefined, undefined, () =>
        process.exit(fault ? 1 : 0),
      );
    else process.exit(fault ? 1 : 0);
  })());
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
process.on("disconnect", () => void stop("Controller disconnected"));
process.on("message", async (m: any) => {
  if (m.type === "stop") {
    void stop();
    return;
  }
  if (m.type !== "start" || started) return;
  started = true;
  sessionDir = m.sessionDir;
  spacePolicy = m.spacePolicy;
  let zoomState = m.zoomState;
  try {
    const input = m.input as StartInput;
    const zoomSettings = m.zoomRoot ? new ZoomSettings(m.zoomRoot) : undefined;
    let recoveryAttempted = false;
    const recoverAuthentication = zoomSettings ? async () => {
      if (recoveryAttempted) throw Error('Zoom sign-in required. Reconnect your account in Settings.');
      recoveryAttempted = true;
      send({ type: 'status', status: 'joining', detail: 'Zoom session expired. Signing in automatically…' });
      zoomState = await recoverZoomSession(zoomSettings, connectionAbort.signal, undefined, persistRecovery, {
        saveFailureFrame: frame => saveDiagnostic("zoom-sign-in-error.png", frame),
      });
    } : undefined;
    config = {
      platform: "zoom",
      authenticated: !!zoomState || !!zoomSettings,
      botName: input.botName,
      automaticLeave: { waitingRoomTimeout: 300000 },
    };
    setHooks({
      onState(state, detail) {
        if (stopRequested) return;
        send({
          type: "status",
          status: state === "awaiting_admission" ? "waiting" : "joining",
          detail:
            state === "blocked" || state === "needs_human_help"
              ? String(detail?.reason || "Zoom requires manual assistance")
              : undefined,
        });
      },
    });
    let connectionAttempt = 0;
    connectionTask = connectWithRetries({
      signal: connectionAbort.signal,
      open: async () => {
        const attempt = ++connectionAttempt;
        if (!zoomState && zoomSettings && recoverAuthentication) await recoverAuthentication();
        return launchZoomBrowser(zoomState, async probe => {
          if (!connectionAbort.signal.aborted)
            await captureDiagnostic(probe, `connection-attempt-${attempt}-error.png`);
        });
      },
      recoverAuthentication,
      async connect(browser) {
        const attempt = connectionAttempt;
        let detach: (() => void) | undefined;
        const closed = new Promise<never>((_, reject) => {
          detach = watchBrowser(browser.page, browser.context, () =>
            reject(Error("The Zoom browser closed unexpectedly")));
        });
        try {
          await Promise.race([
            (async () => {
              await joinZoomMeeting(browser.page, input.meetingUrl, input.botName, config);
              connectionAbort.signal.throwIfAborted();
              await waitForZoomMeetingAdmission(browser.page, 300000, config);
            })(),
            closed,
          ]);
        } catch (error) {
          // Capture before retry cleanup navigates away or closes the failed page.
          // Diagnostic failures must never replace the connection error.
          if (!connectionAbort.signal.aborted)
            await captureDiagnostic(browser.page, `connection-attempt-${attempt}-error.png`);
          throw error;
        } finally { detach?.(); }
      },
      async close(browser) {
        try {
          if (!browser.page.isClosed())
            await leaveZoomMeeting(browser.page, config, "manual_leave");
        } finally { await browser.close(); }
      },
      onChange(state) { send({ type: "attempts", ...state }); },
    }).then(browser => {
      context = browser.context;
      page = browser.page;
      closeBrowser = browser.close;
      detachBrowser = watchBrowser(page, context,
        () => void stop("The Zoom browser closed unexpectedly"));
      return browser;
    });
    await connectionTask;
    if (stopRequested) return;
    // Everything after admission belongs to recording, never to the retry loop.
    await maximizeZoomWindow(page!);
    await dismissZoomPopups(page!);

    await page!
      .getByRole("button", { name: "Got it", exact: true })
      .first()
      .click({ timeout: 1000 })
      .catch(() => {});
    if (config.authenticated)
      await applyMeetingName(page!, input.botName);
    // Some Zoom tenants require an explicit computer-audio confirmation after admission.
    const computer = page!
      .getByRole("button", { name: /Join (?:with )?Computer Audio/i })
      .first();
    if (await computer.isVisible()) await computer.click({ timeout: 3000 });
    if (stopRequested) return;
    popupTimer = setInterval(
      () => void dismissZoomPopups(page!).catch(() => {}),
      5000,
    );
    captureTask = (async () => {
      checkRecordingSpace(sessionDir, 0, false, undefined, spacePolicy);
      const onFault = (error: Error) => void stop(recordingStorageFault(error));
      audio = await createAudioRecorder(page!, sessionDir, onFault, m.sessionId, spacePolicy, storageLocks);
      if (stopRequested) return;
      // A single statfs query per tick, independent of the number of saved chunks.
      spaceTimer = setInterval(() => {
        try { checkRecordingSpace(sessionDir, audio!.chunkBytes, false, undefined, spacePolicy); }
        catch (error) { void stop(recordingStorageFault(error)); }
      }, recordingSpaceInterval);
      spaceTimer.unref();
      if (input.recordingMode === "screenshots") {
        screenshots = await recordScreenshots(sessionDir,
          (path) => captureMeetingScreenshot(page!, path),
          { audioStartedAtMs: audio.startedAtMs, onFault });
      } else if (input.recordingMode !== "audio") {
        screen = await recordScreen(sessionDir, { storageLocks, onFault, env: ffmpegEnvironment(true) });
      }
    })();
    await captureTask;
    if (stopRequested) return;
    removeMonitor = startZoomRemovalMonitor(page!, (error) => stop(error));
    emptyMeetingMonitor = watchEmptyMeeting(
      () => readZoomParticipantCount(page!),
      () => {
        console.log("Leaving Zoom after two minutes without other participants");
        void stop();
      },
    );
    void emptyMeetingMonitor.check();
    send({ type: "status", status: "recording" });
  } catch (e) {
    if (/auth_session_missing|auth_required|Zoom sign-in required/.test(String(e))) send({type:"zoom_auth_expired", zoomState});
    if (!stopRequested) await stop(recordingStorageFault(e));
  }
});
