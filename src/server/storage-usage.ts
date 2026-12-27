import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Controller } from '../core/meetings/controller';
import { AppError } from '../core/meetings/types';
import { filesystemCapacity } from '../core/recording/space';
import { directoryEntries, emptyRecordingUsage, recordingFileUsage, regularBytes } from '../core/recording/usage';
import { meetingDataKeys } from '../plugins';

export function storageUsage(controller: Controller, jiraSources: readonly string[]) {
    let pending: ReturnType<typeof measure> | undefined;
    async function measure() {
        const root = controller.root;
        const recordings = join(root, 'recordings');
        const volumes = [{ name: 'Recordings', ...capacity(recordings) }];
        const [recordingDisk, dataDisk] = await Promise.all([stat(recordings), stat(root)]);
        if (recordingDisk.dev !== dataDisk.dev) volumes.push({ name: 'Application data', ...capacity(root) });

        const counts = { ...emptyRecordingUsage(), pluginResultBytes: 0 };
        const pluginRoot = join(root, 'plugins');
        const pluginEntries = await directoryEntries(pluginRoot);
        const pluginResults = new Map<string, Set<string>>();
        if (pluginEntries) for await (const plugin of pluginEntries) {
            if (!plugin.isDirectory()) continue;
            const directory = join(pluginRoot, plugin.name);
            const entries = await directoryEntries(directory);
            if (!entries) continue;
            const names = new Set<string>();
            for await (const entry of entries) {
                if (!entry.isFile()) continue;
                if (plugin.name === 'issue-insights' && entry.name === 'insights.sqlite')
                    counts.pluginResultBytes += await regularBytes(join(directory, entry.name));
                else if (plugin.name === 'issue-insights' && /^insights\.sqlite-(journal|wal|shm)$/.test(entry.name))
                    counts.temporaryBytes += await regularBytes(join(directory, entry.name));
                else if (entry.name.endsWith('.tmp')) counts.temporaryBytes += await regularBytes(join(directory, entry.name));
                else if (entry.name.endsWith('.json')) names.add(entry.name);
            }
            if (names.size) pluginResults.set(plugin.name, names);
        }

        for (const session of controller.list()) {
            try {
                const directory = controller.getSessionDirectory(session.id);
                const files = await recordingFileUsage(directory, session.files);
                for (const name of Object.keys(files) as (keyof typeof files)[]) counts[name] += files[name];
            } catch (error) {
                // A recording may be deleted while the on-demand measurement runs.
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof AppError && error.status === 404))
                    throw error;
            }
            if (pluginResults.size) for (const { plugin, keys } of meetingDataKeys(session.id, jiraSources)) {
                const names = pluginResults.get(plugin);
                if (!names) continue;
                for (const key of keys) {
                    const name = key + '.json';
                    if (names.delete(name)) counts.pluginResultBytes += await regularBytes(join(pluginRoot, plugin, name));
                }
                if (!names.size) pluginResults.delete(plugin);
            }
        }
        for (const directory of [root, join(root, 'settings')]) {
            const entries = await directoryEntries(directory);
            if (entries) for await (const entry of entries)
                if (entry.isFile() && entry.name.endsWith('.tmp'))
                    counts.temporaryBytes += await regularBytes(join(directory, entry.name));
        }
        return { volumes, ...counts };
    }
    return () => pending ??= measure().catch(() => {
        throw new AppError(503, 'Could not measure storage usage. Check disk and folder permissions.');
    }).finally(() => { pending = undefined; });
}

function capacity(path: string) {
    try { return filesystemCapacity(path); }
    catch { return { totalBytes: null, availableBytes: null }; }
}
