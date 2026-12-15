import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { ProviderError } from '../../errors';

const headerBytes = 44;
const sampleRate = 16000;

// A seekable RIFF header lets the server read the exact PCM length. FFmpeg's
// WAV muxer writes unknown lengths to non-seekable pipes.
function wavHeader(pcmBytes: number) {
    const header = Buffer.alloc(headerBytes);
    header.write('RIFF', 0);
    header.writeUInt32LE(pcmBytes + 36, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcmBytes, 40);
    return header;
}

export async function convertToWav(audio: Readable, path: string, signal: AbortSignal, maxBytes = 256 * 1024 * 1024) {
    signal.throwIfAborted();
    const output = await open(path, 'wx', 0o600);
    try {
        const decoder = spawn(process.env.FFMPEG || 'ffmpeg', [
            '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'pipe',
            '-f', 'matroska', '-i', 'pipe:0', '-map', '0:a:0', '-ac', '1', '-ar', String(sampleRate),
            '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
        ], { stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL' });
        const closed = new Promise<number | null>(resolve => decoder.once('close', resolve));
        // Both a spawn error and an aborted child subsequently emit close.
        decoder.on('error', () => {});
        decoder.stdin.on('error', () => {}); // EPIPE if FFmpeg rejects the input.
        const stop = () => { decoder.kill('SIGKILL'); };
        audio.once('error', stop);
        try {
            audio.pipe(decoder.stdin);
            let pcmBytes = 0;
            async function* boundedWav() {
                yield wavHeader(0);
                for await (const chunk of decoder.stdout) {
                    pcmBytes += chunk.length;
                    if (pcmBytes + headerBytes > maxBytes)
                        throw new ProviderError('whisper', 'request', 'Decoded audio exceeds the local Whisper WAV size limit.');
                    yield chunk;
                }
            }
            for await (const chunk of boundedWav())
                await output.write(chunk);
            const code = await closed;
            signal.throwIfAborted();
            if (code !== 0 || !pcmBytes)
                throw new ProviderError('whisper', 'request', 'FFmpeg could not decode the meeting audio for Whisper.');
            await output.write(wavHeader(pcmBytes), 0, headerBytes, 0);
            return pcmBytes / (2 * sampleRate);
        } finally {
            audio.unpipe(decoder.stdin);
            audio.removeListener('error', stop);
            decoder.stdin.destroy();
            stop();
            await closed;
        }
    } finally {
        await output.close();
    }
}
