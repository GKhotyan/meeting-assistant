import type { Page } from "playwright";
import { join } from "node:path";
import { ffmpegEnvironment } from "../infrastructure/recording-environment";
import type { RecordingSpacePolicy } from "../core/recording/space";
import { AudioWriter } from "../core/recording/writer";
export async function createAudioRecorder(
  page: Page,
  dir: string,
  onFault: (e: Error) => void,
  sessionId?: string,
  policy?: RecordingSpacePolicy,
  storageLocks?: number[],
) {
  const writer = new AudioWriter(dir, { sessionId, policy, storageLocks, env: ffmpegEnvironment(false) });
  let writeError: Error | undefined;
  await page.exposeFunction(
    "__eaChunk",
    (chunk: { chunkSeq: number; base64: string }) => {
      if (writeError) return false;
      try {
        writer.append(chunk.chunkSeq, Buffer.from(chunk.base64, "base64"));
        return true;
      } catch (e) {
        writeError = e as Error;
        onFault(writeError);
        return false;
      }
    },
  );
  await page.addScriptTag({ path: join(process.cwd(), "dist/capture.js") });
  await page.evaluate(async () => {
    const w = window as any;
    w.__eaAudioTracks = new Map();
    const ctx = new AudioContext();
    await ctx.resume();
    const dest = ctx.createMediaStreamDestination();
    const seen = new Set();
    const sources: any[] = [];
    const clock = ctx.createOscillator(),
      silent = ctx.createGain();
    silent.gain.value = 0;
    clock.connect(silent);
    silent.connect(dest);
    clock.start();
    w.__eaSilentClock = clock;
    function attach() {
      for (const el of document.querySelectorAll("audio,video")) {
        const stream = (el as HTMLMediaElement).srcObject;
        if (stream instanceof MediaStream)
          for (const track of stream.getAudioTracks())
            w.__eaAudioTracks.set(track.id, track);
      }
      for (const track of w.__eaAudioTracks.values()) {
        if (seen.has(track.id) || track.readyState === "ended") continue;
        const source = ctx.createMediaStreamSource(new MediaStream([track]));
        source.connect(dest);
        sources.push(source);
        seen.add(track.id);
      }
    }
    attach();
    for (let i = 0; ctx.currentTime < 0.1 && i < 100; i++)
      await new Promise((r) => setTimeout(r, 25));
    if (ctx.currentTime < 0.1) throw Error("The browser audio clock did not start");
    w.__eaAudioTimer = setInterval(attach, 500);
    w.__eaAudioContext = ctx;
    w.__eaRecorder = new w.EngineeringCapture.MediaRecorderChunker({
      stream: dest.stream,
      timesliceMs: 2000,
      onChunk: (c: any) => w.__eaChunk(c),
    });
    await w.__eaRecorder.start();
    if (!w.__eaRecorder.getMediaRecorder())
      throw Error("Could not start MediaRecorder");
  });
  writer.startedAtMs = Date.now();
  return {
    startedAtMs: writer.startedAtMs,
    get chunkBytes() { return writer.chunkBytes; },
    async stop(otherCapturesStopped?: Promise<unknown>) {
      if (!page.isClosed())
        await page.evaluate(async () => {
          const w = window as any;
          clearInterval(w.__eaAudioTimer);
          await w.__eaRecorder?.stop();
          w.__eaSilentClock?.stop();
          await w.__eaAudioContext?.close();
        });
      if (writeError) throw writeError;
      await otherCapturesStopped;
      return writer.finalize();
    },
  };
}
