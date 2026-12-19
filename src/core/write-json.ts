import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function syncDirectory(directory: string) {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
}

// A directory sync failure happens after publication. Callers must not roll back
// in-memory claims or proceed with the external action in this case.
export class PublishedWriteError extends Error {}

export function writeJsonAtomic(path: string, value: unknown, options: {
    compact?: boolean;
    maxBytes?: number;
    durable?: boolean;
} = {}) {
    const text = JSON.stringify(value, null, options.compact ? undefined : 2);
    if (text === undefined || (options.maxBytes !== undefined && Buffer.byteLength(text) > options.maxBytes))
        throw Error('Stored data exceeds limit');
    const previous = lstatSync(path, { throwIfNoEntry: false });
    if (previous && (!previous.isFile() || previous.nlink !== 1)) throw Error('Unsafe storage file');

    const temporary = path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temporary, 'wx', 0o600);
    try {
        try {
            writeFileSync(fd, text);
            if (options.durable) fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(temporary, path);
    } catch (error) {
        try { unlinkSync(temporary); } catch { /* Preserve the original storage error. */ }
        throw error;
    }
    if (options.durable) {
        try { syncDirectory(dirname(path)); }
        catch { throw new PublishedWriteError('Could not confirm storage durability.'); }
    }
}
