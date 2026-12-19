import { AppError } from '../../core/meetings/types';
import { loadConfiguration, restoreAndRestart } from '../../core/configuration-load';
import { normalizeLocalSTTOrigin } from '../../providers/stt/local-http';
import { whisperLanguages } from '../../providers/stt/whisper/languages';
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

    private saved(): { address?: string; language?: string } {
        return loadConfiguration({
            file: 'settings/' + this.providerId + '.json', subsystem: this.providerId === 'whisper' ? 'Whisper' : 'GigaAM',
            recovery: restoreAndRestart, status: 500,
        }, () => this.store.read(this.key), saved => {
            if (saved === undefined || saved === null) return {};
            if (typeof saved === 'string' && normalizeLocalSTTOrigin(saved) === saved) return { address: saved };
            if (this.providerId !== 'whisper' || typeof saved !== 'object' || Array.isArray(saved)) throw Error();
            const { address, language } = saved as Record<string, unknown>;
            if (address !== undefined && (typeof address !== 'string' || normalizeLocalSTTOrigin(address) !== address)) throw Error();
            if (language !== undefined && (typeof language !== 'string' || !whisperLanguages.includes(language))) throw Error();
            return { address, language };
        });
    }

    metadata() {
        const saved = this.saved();
        const address = saved.address ?? (this.installationOrigin ? normalizeLocalSTTOrigin(this.installationOrigin) : '');
        return { address, source: saved.address ? 'saved' as const : address ? 'environment' as const : null,
            ...(this.providerId === 'whisper' && { language: saved.language ?? 'ru', languages: whisperLanguages }) };
    }

    address() { return this.metadata().address; }

    save(address: unknown) { return this.update({ address }); }

    update(value: unknown) {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new AppError(400, 'Invalid transcription provider settings.');
        const { address, language } = value as Record<string, unknown>;
        if (Object.keys(value).some(key => key !== 'address' && (key !== 'language' || this.providerId !== 'whisper')) ||
            (address === undefined && language === undefined))
            throw new AppError(400, 'Invalid transcription provider settings.');
        if (language !== undefined && (typeof language !== 'string' || !whisperLanguages.includes(language)))
            throw new AppError(400, 'Choose a supported Whisper language.');
        const saved = this.saved();
        const next = address === undefined ? saved.address : localSTTAddress(address);
        this.store.write(this.key, this.providerId === 'whisper' ? { address: next, language: language ?? saved.language } : next);
        return this.metadata();
    }

    reset() {
        const { language } = this.saved();
        this.store.write(this.key, language === undefined ? null : { language });
        return this.metadata();
    }
}
