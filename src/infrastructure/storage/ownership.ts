import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, statfsSync, statSync } from 'node:fs';

// The helper locks Node's open file description, then exits. A second process
// must observe contention on an independent open after the helper has gone.
const lock = `
import fcntl
try:
    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print("busy")
else:
    print("locked")
`;

function tryLock(fd: number) {
    const result = spawnSync('python3', ['-I', '-S', '-B', '-c', lock], {
        stdio: ['ignore', 'pipe', 'ignore', fd], timeout: 5000, killSignal: 'SIGKILL',
        encoding: 'utf8', env: { PATH: process.env.PATH },
    });
    if (result.status !== 0 || result.error) throw Error();
    if (result.stdout === 'locked\n') return true;
    if (result.stdout === 'busy\n') return false;
    throw Error();
}

export class OwnershipError extends Error {
    constructor() {
        super('Storage ownership unavailable. Stop other instances and recording processes, then check local volume access and locking support.');
    }
}

function supportedVolume(path: string, fd: number) {
    const type = statfsSync(path).type >>> 0;
    if (process.platform === 'darwin') return type === 26; // APFS
    if (process.platform !== 'linux') return false;
    // ext, XFS, Btrfs, tmpfs, overlay. Restrict FUSE to Docker Desktop transports.
    if (type !== 0x65735546) return [0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630].includes(type);
    const mount = /^mnt_id:\s+(\d+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1];
    const info = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(line => line.startsWith(mount + ' '));
    return !!info && / - (virtiofs|fuse\.grpcfuse) /.test(info);
}

// Directory locks survive bind mounts and path aliases without a replaceable
// lock file. Keep the descriptors until process exit, including shutdown drain.
export function ownDirectory(path: string) {
    let owner: number | undefined;
    try {
        const flags = constants.O_RDONLY | constants.O_DIRECTORY;
        owner = openSync(path, flags);
        if (!supportedVolume(path, owner) || !tryLock(owner)) throw Error();
        const probe = openSync(path, flags);
        try {
            const held = fstatSync(owner, { bigint: true });
            const current = statSync(path, { bigint: true });
            if (held.dev !== current.dev || held.ino !== current.ino || tryLock(probe)) throw Error();
        } finally { closeSync(probe); }
        return owner;
    } catch {
        if (owner !== undefined) closeSync(owner);
        throw new OwnershipError();
    }
}
