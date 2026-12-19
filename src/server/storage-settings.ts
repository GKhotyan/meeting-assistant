import { AppError } from '../core/meetings/types';
import { ConfigurationLoadError, loadConfiguration, restoreAndRestart } from '../core/configuration-load';
import { cleanupDay, cleanupRule, type CleanupResult, type CleanupRule, type MediaCleanup } from '../core/recording/cleanup';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';

interface Run extends CleanupResult {
    at: string;
    error?: string;
}
interface State extends CleanupRule {
    enabled: boolean;
    nextRunAt?: string;
    lastRun?: Run;
}
const key = ['settings', 'storage-cleanup.json'];
const defaults: State = { enabled: false, days: 30, types: ['audio', 'screen', 'screenshot'], protectAudio: true };

export class StorageSettings {
    private timer?: ReturnType<typeof setInterval>;
    private revision = 0;
    private running = false;
    private closed = false;

    constructor(private store: Pick<ScopedStore, 'read' | 'write'>, private cleanup: Pick<MediaCleanup, 'automatic'>) {}

    get(): State {
        return loadConfiguration({ file: 'settings/storage-cleanup.json', subsystem: 'Storage cleanup', recovery: restoreAndRestart },
            () => this.store.read(key), value => {
                const saved = value as State | undefined;
                if (saved === undefined) return structuredClone(defaults);
                if (!saved || typeof saved.enabled !== 'boolean' || (saved.enabled && !Number.isFinite(Date.parse(saved.nextRunAt ?? ''))))
                    throw Error();
                return { ...saved, ...cleanupRule(saved) };
            });
    }

    save(input: unknown, now = Date.now()) {
        const rule = cleanupRule(input);
        const { enabled } = input as { enabled?: unknown };
        if (typeof enabled !== 'boolean') throw new AppError(400, 'Choose whether to enable automatic cleanup.');
        const previous = this.get();
        const unchanged = rule.days === previous.days && rule.protectAudio === previous.protectAudio &&
            rule.types.length === previous.types.length && rule.types.every(type => previous.types.includes(type));
        const nextRunAt = enabled
            ? previous.enabled && unchanged ? previous.nextRunAt : new Date(now + cleanupDay).toISOString()
            : undefined;
        const state = { ...rule, enabled, nextRunAt, lastRun: previous.lastRun };
        this.store.write(key, state);
        this.revision++;
        return state;
    }

    async tick(now = Date.now()) {
        if (this.closed || this.running) return;
        const state = this.get();
        if (!state.enabled || now < Date.parse(state.nextRunAt!)) return;
        const revision = this.revision;
        const current = () => !this.closed && this.revision === revision;
        const at = new Date(now).toISOString();
        this.running = true;
        try {
            const result = await this.cleanup.automatic(state, now, current).catch(error => ({
                deletedFiles: 0, freedBytes: 0, skippedFiles: 0, errors: 1,
                error: error instanceof AppError ? error.message : 'Cleanup could not finish. Check the server logs.',
            }));
            if (result && current())
                this.store.write(key, { ...state, nextRunAt: new Date(now + cleanupDay).toISOString(), lastRun: { at, ...result } });
        } finally {
            this.running = false;
        }
    }

    start() {
        if (this.closed || this.timer) return;
        const run = () => {
            void this.tick().catch(error => console.error(error instanceof ConfigurationLoadError
                ? error.message : 'Could not save the storage cleanup schedule.'));
        };
        this.timer = setInterval(run, 60000).unref();
        run();
    }
    close() {
        this.closed = true;
        clearInterval(this.timer);
    }
}
