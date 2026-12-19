import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

/** Trusted parent directory. Reject special files before open and verify the actual descriptor. */
export function openRegularFile(path: string, maxBytes = Number.MAX_SAFE_INTEGER) {
    const before = lstatSync(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) throw Error('Unsafe storage file');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > maxBytes)
            throw Error('Invalid stored data');
        return { fd, size: stat.size };
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

export function readRegularFile(path: string, maxBytes: number) {
    const { fd, size } = openRegularFile(path, maxBytes);
    try {
        const bytes = Buffer.allocUnsafe(size);
        for (let offset = 0; offset < size;) {
            const count = readSync(fd, bytes, offset, size - offset, offset);
            if (!count) throw Error('Incomplete file');
            offset += count;
        }
        if (fstatSync(fd).size !== size) throw Error('File size changed');
        return bytes;
    } finally { closeSync(fd); }
}

export function readJsonFile(path: string, maxBytes: number) {
    return parseJsonBytes(readRegularFile(path, maxBytes));
}

export function readOptionalJsonFile(path: string, maxBytes: number): unknown {
    try { return readJsonFile(path, maxBytes); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

export class JsonContentError extends Error {
    constructor(readonly category: 'Invalid UTF-8' | 'Invalid JSON') { super(category); }
}

export function parseJsonBytes(bytes: Buffer) {
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new JsonContentError('Invalid UTF-8'); }
    try { return JSON.parse(text); }
    catch { throw new JsonContentError('Invalid JSON'); }
}
