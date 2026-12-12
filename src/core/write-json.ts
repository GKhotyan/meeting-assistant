import { randomUUID } from 'node:crypto';
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

export function writeJsonAtomic(path: string, value: unknown) {
    const temporary = path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temporary, 'wx', 0o600);
    try {
        try {
            writeFileSync(fd, JSON.stringify(value, null, 2));
        } finally {
            closeSync(fd);
        }
        renameSync(temporary, path);
    } catch (error) {
        try { unlinkSync(temporary); } catch { /* Preserve the original storage error. */ }
        throw error;
    }
}
