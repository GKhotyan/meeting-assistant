import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, statfsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { syncDirectory } from '../../../core/write-json';
import { ScopedStore } from '../scoped-store';
import { ownDirectory } from '../ownership';
import { configure, integrity, transaction, verifySchema } from './schema';
import { ensure, StorageError } from './errors';

export function compatible(version: string) {
    const [major, minor] = version.split('.').map(Number);
    return major >= 24 || major === 23 && minor >= 8 || major === 22 && minor >= 16;
}

function driver() {
    ensure(!isMainThread && compatible(process.versions.node), 'unsupported');
    try {
        const sqlite: typeof import('node:sqlite') = require('node:sqlite');
        ensure(typeof sqlite.DatabaseSync === 'function' && typeof sqlite.backup === 'function', 'unsupported');
        return sqlite;
    } catch { throw new StorageError('unsupported'); }
}

const marker = ['settings', 'issue-insights.json'];
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true });

function inspect(path: string, dir = false, privateMode = true) {
    const s = stat(path);
    if (!s) return;
    ensure((dir ? s.isDirectory() : s.isFile() && s.nlink === 1n) &&
        Number(s.uid) === process.getuid?.() && !(Number(s.mode) & (privateMode ? 0o077 : 0o022)), 'corrupt');
    return s;
}

function location(root: string) {
    ensure(isAbsolute(root) && resolve(root) === root && !root.includes('\0'));
    root = realpathSync(root);
    const parent = join(root, 'plugins'), dir = join(parent, 'issue-insights');
    const file = join(dir, 'insights.sqlite'), store = new ScopedStore(root);
    function inspectPaths() {
        inspect(join(root, 'settings'), true, false);
        inspect(join(root, ...marker));
        inspect(parent, true, false);
        inspect(dir, true);
        const info = inspect(file);
        for (const suffix of ['-journal', '-wal', '-shm']) {
            if (inspect(file + suffix)) ensure(info && suffix === '-journal', 'corrupt');
        }
        return info;
    }
    return { root, parent, dir, file, store, inspectPaths };
}

// A missing marker alone never means that deletion can skip the database.
export function installedDatabase(root: string) {
    const path = location(root);
    // Existing installations without this plugin need no SQLite permissions or runtime.
    for (const dir of [path.parent, join(path.root, 'settings')]) {
        const s = stat(dir);
        ensure(!s || s.isDirectory(), 'corrupt');
    }
    if (!stat(path.dir) && !stat(join(path.root, ...marker))) return;
    const file = path.inspectPaths();
    const stamp = inspect(join(path.root, ...marker));
    if (!file && !stamp) return;
    ensure(file && stamp, 'corrupt');
    return [file.dev, file.ino, stamp.dev, stamp.ino, stamp.ctimeNs].join('/');
}

function paths(directory: string, create: boolean) {
    const { root, parent, dir, file, store, inspectPaths } = location(directory);
    const before = inspectPaths();
    let state;
    try { state = store.read(marker) as { version: number; state: string; installation: string } | undefined; }
    catch { throw new StorageError('corrupt'); }
    const fresh = state === undefined;
    if (fresh) {
        ensure(!before, 'corrupt');
        ensure(create, 'missing');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        syncDirectory(parent);
        syncDirectory(root);
    } else {
        ensure(state?.version === 1 && state.state === 'ready' && /^[a-f0-9]{32}$/.test(state.installation), 'corrupt');
        ensure(before, 'missing');
        ensure(before.size >= 100n, 'corrupt');
    }
    ensure(realpathSync(dir) === dir, 'corrupt');
    return {
        file, dir, fresh, installation: state?.installation, inspectPaths, marker: join(root, ...marker),
        initialize() {
            ensure(fresh && !inspectPaths() && store.read(marker) === undefined, 'conflict');
            store.write(marker, { version: 1, state: 'initializing', installation: null }, true);
            closeSync(openSync(file, 'wx', 0o600));
        },
        ready(installation: string) {
            syncDirectory(dir);
            store.write(marker, { version: 1, state: 'ready', installation }, true);
        },
    };
}

export type Options = { root: string; create?: boolean; repairIndexes?: boolean; reserveBytes?: number };

export function openDatabase(options: Options) {
    const sqlite = driver();
    const path = paths(options.root, !!options.create);
    const reserve = options.reserveBytes ?? 272 * 1024 * 1024;
    ensure(Number.isSafeInteger(reserve) && reserve >= 0);
    function space(bytes = 0, dir = path.dir) {
        const fs = statfsSync(dir);
        ensure(fs.bavail * fs.bsize >= reserve + Math.max(16 * 1024 * 1024, bytes), 'space');
    }
    let lock: number;
    try { lock = ownDirectory(path.dir); } catch { throw new StorageError('busy'); }
    let opened: import('node:sqlite').DatabaseSync | undefined;
    try {
        if (path.fresh) { space(); path.initialize(); }
        const original = path.inspectPaths();
        ensure(original, 'missing');
        const db = opened = new sqlite.DatabaseSync(path.file);
        const installation = configure(db, path.fresh, !!options.repairIndexes);
        if (path.fresh) path.ready(installation);
        else ensure(path.installation === installation, 'corrupt');
        const stamp = inspect(path.marker);
        ensure(stamp, 'corrupt');
        function check() {
            const now = path.inspectPaths();
            const current = stat(path.marker);
            ensure(current && current.dev === stamp!.dev && current.ino === stamp!.ino &&
                current.ctimeNs === stamp!.ctimeNs && now && now.size >= 100n &&
                now.dev === original!.dev && now.ino === original!.ino, 'corrupt');
            return Number(now.size);
        }
        if (options.repairIndexes) {
            space(2 * check());
            transaction(db, () => { verifySchema(db, true); integrity(db); });
        }
        if (db.prepare("SELECT 1 FROM attempt WHERE status='running' LIMIT 1").get()) {
            transaction(db, () => {
                db.exec(`UPDATE meeting SET rev=rev+1 WHERE (sid,mid) IN
                    (SELECT sid,mid FROM attempt WHERE status='running')`);
                db.prepare("UPDATE attempt SET status='interrupted',ended_ms=? WHERE status='running'").run(Date.now());
            });
        }
        return {
            db, check, space,
            async backup(destination: string) {
                const size = check();
                const copy = paths(destination, true);
                space(2 * size, copy.dir);
                copy.initialize();
                await sqlite.backup(db, copy.file);
                ensure(copy.inspectPaths(), 'corrupt');
                // The only additional handle is a short-lived read-only verifier of the independent copy.
                const snapshot = new sqlite.DatabaseSync(copy.file, { readOnly: true });
                try {
                    verifySchema(snapshot);
                    ensure(snapshot.prepare('SELECT installation FROM identity').get()?.installation === installation, 'corrupt');
                    integrity(snapshot);
                } finally { snapshot.close(); }
                copy.ready(installation);
                return { integrity: 'ok', schema: 1 } as const;
            },
            close() { try { db.close(); } finally { closeSync(lock); } },
        };
    } catch (e) {
        try { opened?.close(); } finally { closeSync(lock); }
        throw e;
    }
}
export type Database = ReturnType<typeof openDatabase>;
