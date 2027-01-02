import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { unlinkSync, mkdirSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { readJsonFile } from '../../core/read-file';
import { PublishedWriteError, publishJsonFile, syncDirectory, writeJsonAtomic } from '../../core/write-json';

export const analyticsSnapshotBytes = 64 * 1024 * 1024;
const maxBytes = 1024 * 1024;
// Only the lowercase UUIDv4 suffix produced by writeJsonAtomic.
const temporaryName = /^(.+\.json)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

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
        try {
            return readJsonFile(path, maxBytes);
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw e;
        }
    }
    /** Validate the entire selection before unlinking. Missing files are already clean. */
    private selectedFiles(files: string[][]) {
        const directories = new Map<string, Set<string>>();
        for (const parts of files) {
            const path = this.path(parts);
            const directory = dirname(path);
            if (!directories.has(directory)) directories.set(directory, new Set());
            directories.get(directory)!.add(basename(path));
        }
        const paths: string[] = [];
        for (const [directory, keys] of directories) {
            if (!lstatSync(directory, { throwIfNoEntry: false })) continue;
            for (const name of readdirSync(directory)) {
                if (!keys.has(name)) {
                    const match = temporaryName.exec(name);
                    if (!match || !keys.has(match[1])) continue;
                }
                const path = join(directory, name);
                const stat = lstatSync(path);
                if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe storage file');
                paths.push(path);
            }
        }
        return paths;
    }
    validateRemoval(files: string[][]) { this.selectedFiles(files); }
    removeFiles(files: string[][]) {
        for (const path of this.selectedFiles(files)) {
            try { unlinkSync(path); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
    }
    /** Host only. Keep the larger limit confined to this one filename family. */
    analyticsSnapshot(namespace: string) {
        if (!/^[a-f0-9]{64}$/.test(namespace)) throw Error('Unsafe namespace');
        const parts = ['plugins', 'jira-analytics', 'snapshot-' + namespace + '.json'];
        return {
            stat: () => lstatSync(this.path(parts), { bigint: true, throwIfNoEntry: false }),
            read: () => readJsonFile(this.path(parts), analyticsSnapshotBytes),
            replace: (value: unknown, checkSpace: (bytes: number) => void, publish: (name: string) => void) =>
                this.save(parts, value, true, analyticsSnapshotBytes, checkSpace, temporary => publish(basename(temporary))),
            publish: (name: string) => {
                if (temporaryName.exec(name)?.[1] !== parts[2]) throw Error('Invalid temporary file');
                publishJsonFile(this.path([...parts.slice(0, -1), name]), this.path(parts));
            },
        };
    }
    write(parts: string[], value: unknown, durable = false) {
        this.save(parts, value, durable, maxBytes);
    }
    /** Host-only recording path. Flush the bounded temporary file off the event loop,
     * then recheck admission and publish together, without an intervening await. */
    async writeDeferred(parts: string[], value: unknown, admit: () => void) {
        const text = JSON.stringify(value);
        if (!text || Buffer.byteLength(text) > maxBytes) throw Error('Stored data exceeds limit');
        for (let i = 1; i < parts.length; i++)
            mkdirSync(this.path(parts.slice(0, i)), { recursive: true, mode: 0o700 });
        const path = this.path(parts);
        const temporary = path + '.' + randomUUID() + '.tmp';
        const fd = await open(temporary, 'wx', 0o600);
        try {
            try {
                await fd.writeFile(text);
                await fd.sync();
            } finally { await fd.close(); }
            admit();
            publishJsonFile(temporary, this.path(parts));
        } catch (error) {
            await unlink(temporary).catch(() => {});
            throw error;
        }
    }
    private save(parts: string[], value: unknown, durable: boolean, limit: number,
        checkSpace?: (bytes: number) => void, publish?: (temporary: string) => void) {
        for (let i = 1; i < parts.length; i++) {
            const dir = this.path(parts.slice(0, i));
            mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        writeJsonAtomic(this.path(parts), value, { compact: true, maxBytes: limit, durable, checkSpace, publish });
        // Persist the directory entries for the plugin namespace too, including on retry.
        if (durable) {
            try {
                for (let i = parts.length - 2; i >= 0; i--) syncDirectory(this.path(parts.slice(0, i)));
            } catch (error) {
                if (publish) throw new PublishedWriteError('Could not confirm storage durability.');
                throw error;
            }
        }
    }
}
