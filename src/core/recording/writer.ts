import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { RecordingFile } from "../meetings/types";
import { readRegularFile } from "../read-file";
import { checkRecordingSpace, type RecordingSpacePolicy } from "./space";
import { recoveryChunkName } from "./usage";
import { recoveryFile, saveAudioFinalization } from "./recovery";

export const ffmpeg = process.env.FFMPEG || "ffmpeg";

async function run(args: string[], env: NodeJS.ProcessEnv | undefined, storageLocks: number[] = []) {
    await new Promise<void>((resolve, reject) => {
        const p = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe", ...storageLocks], env });
        let err = "";
        p.stderr!.on("data", (d) => (err = (err + d).slice(-1500)));
        p.on("error", reject);
        p.on("close", (code) => {
            if (code === 0) resolve();
            else if (/No space left on device|Disk quota exceeded/i.test(err))
                reject(Error("Recording storage is full or over quota. Saved recovery chunks are kept."));
            else reject(Error("Could not finalize audio. Saved recovery chunks are kept."));
        });
    });
}

export class AudioWriter {
    startedAtMs = Date.now();
    private readonly parts: string;
    private savedBytes = 0;
    get chunkBytes() { return this.savedBytes; }

    constructor(readonly dir: string, private readonly options: {
        sessionId?: string;
        policy?: RecordingSpacePolicy;
        available?: (directory: string) => number;
        env?: NodeJS.ProcessEnv;
        storageLocks?: number[];
    } = {}) {
        this.parts = join(dir, "audio-parts");
        mkdirSync(this.parts, { mode: 0o700 });
    }

    append(sequence: number, bytes: Buffer) {
        if (!Number.isSafeInteger(sequence) || sequence < 0)
            throw Error("Invalid audio sequence");
        if (!bytes.length) return;
        const path = join(this.parts, String(sequence).padStart(6, "0") + ".webm");
        if (lstatSync(path, { throwIfNoEntry: false })) throw Error("Duplicate audio sequence");
        const partial = path + ".partial";
        writeFileSync(partial, bytes, { flag: "wx", mode: 0o600 });
        // Only fully written chunks enter the sequence. A failed tail remains separate.
        renameSync(partial, path);
        this.savedBytes += bytes.length;
    }

    async finalize(): Promise<RecordingFile> {
        const files = readdirSync(this.parts)
            .filter(name => recoveryChunkName.test(name))
            .sort((a, b) => a.length - b.length || a.localeCompare(b));
        if (!files.length) throw Error("No audio received");
        for (let i = 0; i < files.length; i++)
            if (files[i] !== String(i).padStart(6, "0") + ".webm")
                throw Error("Missing audio sequence");

        checkRecordingSpace(this.dir, this.chunkBytes, true, this.options.available, this.options.policy);
        const raw = join(this.dir, "audio-stream.partial.webm");
        const out = join(this.dir, "audio-finalizing.webm");
        const target = join(this.dir, "audio.webm");
        if (lstatSync(target, { throwIfNoEntry: false })) throw Error("Finalized audio already exists");
        const identities = [];
        const fd = openSync(raw, "wx", 0o600);
        try {
            for (const file of files) {
                const path = join(this.parts, file);
                const before = recoveryFile(path);
                const bytes = readRegularFile(path, Number.MAX_SAFE_INTEGER);
                if (before.identity !== recoveryFile(path).identity) throw Error("Audio recovery chunk changed");
                writeFileSync(fd, bytes);
                identities.push(before.identity);
            }
        } finally {
            closeSync(fd);
        }
        // FFmpeg opens an existing private file. The temporary file is never a download.
        closeSync(openSync(out, "wx", 0o600));
        await run([
            "-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output",
            "-y", "-i", raw, "-map", "0:a:0", "-c:a", "copy", out,
        ], this.options.env, this.options.storageLocks);
        const bytes = statSync(out).size;
        if (!bytes) throw Error("Finalized audio is empty");
        renameSync(out, target);
        if (this.options.sessionId) {
            try { saveAudioFinalization(this.dir, this.options.sessionId, identities); }
            catch { console.warn("Could not save finalization evidence. Recovery chunks will be kept."); }
        }
        try { unlinkSync(raw); }
        catch { console.warn("Could not remove the temporary audio stream after finalization."); }
        return {
            id: "audio",
            name: "audio.webm",
            kind: "audio",
            status: "ready",
            startedAtMs: this.startedAtMs,
            endedAtMs: Date.now(),
            bytes,
        };
    }
}

export async function recordScreen(dir: string, options: {
    inputArgs?: string[];
    env?: NodeJS.ProcessEnv;
    storageLocks?: number[];
    onFault?: (error: Error) => void;
} = {}) {
    const partial = join(dir, "screen.partial.mp4"), target = join(dir, "screen.mp4"), startedAtMs = Date.now();
    closeSync(openSync(partial, "wx", 0o600));
    let stopped = false;
    let errorText = "";
    const p = spawn(ffmpeg, [
        "-hide_banner",
        "-v",
        "error",
        "-y",
        ...(options.inputArgs || [
            "-f",
            "x11grab",
            "-framerate",
            "15",
            "-video_size",
            "1920x1080",
            "-i",
            process.env.DISPLAY || ":99",
        ]),
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+frag_keyframe+empty_moov+default_base_moof",
        partial,
    ], { stdio: ["pipe", "ignore", "pipe", ...(options.storageLocks ?? [])], env: options.env });
    p.stdin!.on("error", () => { });
    p.stderr!.on("data", (d) => (errorText = (errorText + d).slice(-1500)));
    const done = new Promise<void>((resolve, reject) => {
        p.on("error", reject);
        p.on("exit", (code) => code === 0
            ? resolve()
            : reject(Error("Video recording failed: " + errorText)));
    });
    done.catch((e) => {
        if (!stopped)
            options.onFault?.(e);
    });
    await new Promise<void>((resolve, reject) => {
        p.once("spawn", resolve);
        p.once("error", reject);
    });
    // Catch failures that occur immediately after exec (e.g. missing X display).
    await Promise.race([
        done.then(() => {
            throw Error("Video recording ended unexpectedly");
        }),
        new Promise((r) => setTimeout(r, 250)),
    ]);
    let stopping: Promise<RecordingFile> | undefined;
    return {
        stop() {
            return (stopping ??= (async () => {
                stopped = true;
                p.stdin!.write("q\n");
                const timer = setTimeout(() => p.kill("SIGKILL"), 15000);
                try {
                    await done;
                }
                finally {
                    clearTimeout(timer);
                }
                if (!existsSync(partial) || statSync(partial).size === 0)
                    throw Error("Video recording is empty");
                renameSync(partial, target);
                return {
                    id: "screen",
                    name: "screen.mp4",
                    kind: "screen",
                    status: "ready",
                    startedAtMs,
                    endedAtMs: Date.now(),
                    bytes: statSync(target).size,
                } as RecordingFile;
            })());
        },
    };
}
