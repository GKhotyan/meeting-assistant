import { createHash } from 'node:crypto';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';

// Only negative evidence, shared by meetings using the same account and Jira project.
// Keep both the requested key and its last known numeric ID when available.
type Target = { connectionId: string; projectId: string };
export function jiraCardAccess(store: ScopedStore) {
    const running = new Set<string>();
    function path({ connectionId, projectId }: Target) {
        const name = createHash('sha256').update(JSON.stringify([connectionId, projectId])).digest('hex');
        return ['plugins', 'jira', 'denied-' + name + '.json'];
    }
    function read(target: Target) {
        const saved = store.read(path(target));
        if (saved === undefined) return new Set<string>();
        if (!Array.isArray(saved) || !saved.every(v => typeof v === 'string' && /^(?:[1-9]\d*|[A-Z][A-Z0-9_]*-[1-9]\d*)$/.test(v)))
            throw Error('Invalid Jira restrictions');
        return new Set<string>(saved);
    }
    function begin(target: Target, keys: string[], prior: Record<string, string>) {
        const file = path(target);
        const lock = (key: string) => file[2] + '/' + key;
        const checked = keys.flatMap(key => prior[key] ? [key, prior[key]] : [key]);
        const locks = checked.map(lock);
        if (locks.some(key => running.has(key))) throw Error('Jira issues are being checked');
        const before = read(target);
        const pending = new Set([...before, ...checked]);
        // A crash or failed final write must not reopen an earlier positive card.
        store.write(file, [...pending], true);
        locks.forEach(key => running.add(key));
        return (confirmed: Record<string, string>, denied: Set<string>) => {
            locks.forEach(key => running.delete(key));
            const next = read(target);
            for (const key of keys) {
                if (denied.has(key)) continue;
                if (confirmed[key] || !before.has(key)) next.delete(key);
                const id = confirmed[key];
                if (id && !running.has(lock(id)) && (prior[key] === id || before.has(id))) next.delete(id);
                if (!id && prior[key] && !before.has(prior[key])) next.delete(prior[key]);
            }
            store.write(file, [...next], true);
        };
    }
    return { read, begin };
}
