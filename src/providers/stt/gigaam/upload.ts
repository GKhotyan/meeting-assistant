import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

/** gigastt sends its response headers after inference. Use the job's abort signal as the deadline. */
export function postWebm(address: string, audio: Readable, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    const url = new URL(address);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const request = send(url, { method: 'POST', headers, signal, agent: false }, incoming => {
            audio.unpipe(request);
            if (!request.writableEnded) request.end();
            const status = incoming.statusCode ?? 502;
            const responseHeaders = new Headers();
            if (incoming.headers['content-length'] !== undefined)
                responseHeaders.set('content-length', incoming.headers['content-length']);
            if (status === 204 || status === 205 || status === 304) {
                incoming.resume();
                resolve(new Response(null, { status, headers: responseHeaders }));
            } else {
                const body = Readable.toWeb(incoming, {
                    strategy: { highWaterMark: incoming.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
                }) as ReadableStream<Uint8Array>;
                resolve(new Response(body, { status, headers: responseHeaders }));
            }
        });
        const abortUpload = (error: Error) => { request.destroy(error); };
        request.on('error', reject);
        audio.once('error', abortUpload);
        request.once('close', () => {
            audio.unpipe(request);
            audio.off('error', abortUpload);
        });
        audio.pipe(request);
    });
}
