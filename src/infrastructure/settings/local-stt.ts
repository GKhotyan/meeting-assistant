import { AppError } from '../../core/meetings/types';
import { loadConfiguration, restoreAndRestart } from '../../core/configuration-load';
import { normalizeLocalSTTOrigin } from '../../providers/stt/local-http';
import { ScopedStore } from '../storage/scoped-store';

export function localSTTAddress(value: unknown): string {
    try {
        if (typeof value !== 'string' || value.length > 512 || !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value.trim())) throw Error();
        return normalizeLocalSTTOrigin(value.trim());
    } catch {
        throw new AppError(400, 'Enter an HTTP or HTTPS server URL without credentials, a path, query, or fragment.');
    }
}

export class LocalSTTSettings {
    private readonly store: ScopedStore;
    private readonly key: string[];

    constructor(root: string, private readonly providerId: 'whisper' | 'gigaam', private readonly installationOrigin?: string) {
        this.store = new ScopedStore(root);
        this.key = ['settings', providerId + '.json'];
    }

    private savedAddress() {
        return loadConfiguration({
            file: 'settings/' + this.providerId + '.json', subsystem: this.providerId === 'whisper' ? 'Whisper' : 'GigaAM',
            recovery: restoreAndRestart, status: 500,
        }, () => this.store.read(this.key), saved => {
            if (saved === undefined || saved === null) return;
            if (typeof saved !== 'string' || normalizeLocalSTTOrigin(saved) !== saved) throw Error();
            return saved;
        });
    }

    metadata() {
        const saved = this.savedAddress();
        if (saved !== undefined) return { address: saved, source: 'saved' as const };
        const address = this.installationOrigin ? normalizeLocalSTTOrigin(this.installationOrigin) : '';
        return { address, source: address ? 'environment' as const : null };
    }

    address() { return this.metadata().address; }

    save(address: unknown) {
        const next = localSTTAddress(address);
        this.savedAddress();
        this.store.write(this.key, next);
        return this.metadata();
    }

    reset() {
        this.savedAddress();
        this.store.write(this.key, null);
        return this.metadata();
    }
}
