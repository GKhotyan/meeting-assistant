export function normalizeLocalSTTOrigin(origin: string): string {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash)
        throw Error('Expected an HTTP(S) origin without credentials, a path, query or fragment.');
    return url.origin;
}

export async function readBoundedJSON(response: Response, limit: number) {
    const reader = response.body?.getReader();
    if (!reader) throw Error('Missing response body');
    try {
        if (Number(response.headers.get('content-length')) > limit) throw Error('Response exceeds limit');
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) throw Error('Response exceeds limit');
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } finally {
        await reader.cancel();
    }
}
