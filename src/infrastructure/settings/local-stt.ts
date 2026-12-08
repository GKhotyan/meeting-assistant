import { AppError } from '../../core/meetings/types';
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

    constructor(root: string, providerId: string, private readonly installationOrigin?: string) {
        this.store = new ScopedStore(root);
        this.key = ['settings', providerId + '.json'];
    }

    metadata() {
        const saved = this.store.read(this.key);
        if (saved !== undefined && saved !== null) {
            if (typeof saved !== 'string' || normalizeLocalSTTOrigin(saved) !== saved) throw Error('Invalid stored STT server address');
            return { address: saved, source: 'saved' as const };
        }
        const address = this.installationOrigin ? normalizeLocalSTTOrigin(this.installationOrigin) : '';
        return { address, source: address ? 'environment' as const : null };
    }

    address() { return this.metadata().address; }

    save(address: unknown) {
        this.store.write(this.key, localSTTAddress(address));
        return this.metadata();
    }

    reset() {
        this.store.write(this.key, null);
        return this.metadata();
    }
}
