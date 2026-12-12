import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
/** Trusted root, fixed relative segments; reject symlinks at every descendant. Single-process writer. */
export class ScopedStore {
    constructor(private root: string) { }
    private path(parts: string[]) {
        let path = resolve(this.root);
        for (const part of parts) {
            if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(part) || part === '.' || part === '..')
                throw Error('Unsafe storage key');
            path = join(path, part);
            if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
                throw Error('Unsafe storage path');
        }
        return path;
    }
    read(parts: string[]): unknown {
        const path = this.path(parts);
        let fd: number | undefined;
        try {
            fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > 1024 * 1024)
                throw Error('Invalid stored data');
            return JSON.parse(readFileSync(fd, 'utf8'));
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT')
                return undefined;
            throw e;
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    /** Validate the entire selection before unlinking. Missing files are already clean. */
    removeFiles(files: string[][]) {
        const paths: string[] = [];
        for (const parts of files) {
            const path = this.path(parts);
            const stat = lstatSync(path, { throwIfNoEntry: false });
            if (!stat) continue;
            if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe storage file');
            paths.push(path);
        }
        for (const path of paths) {
            try { unlinkSync(path); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
    }
    write(parts: string[], value: unknown) {
        const text = JSON.stringify(value);
        if (text === undefined || Buffer.byteLength(text) > 1024 * 1024)
            throw Error('Stored data exceeds limit');
        for (let i = 1; i < parts.length; i++) {
            const dir = this.path(parts.slice(0, i));
            mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        const path = this.path(parts), tmp = path + '.' + randomUUID() + '.tmp';
        try {
            writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
            renameSync(tmp, path);
        }
        finally {
            try {
                unlinkSync(tmp);
            }
            catch { }
        }
    }
}
