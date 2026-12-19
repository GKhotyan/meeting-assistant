export { CredentialStore } from "../security/credential-store";
import { CredentialStore } from "../security/credential-store";
import { cleanKey } from "../security/api-key";
import { AppError } from '../../core/meetings/types';
import { loadConfiguration, restoreAndRestart } from '../../core/configuration-load';
import { deepgramLanguages } from '../../providers/stt/deepgram';
export { cleanKey } from "../security/api-key";
/** Credentials stay server-side and separate from recording preferences. */
export class DeepgramSettings {
    private store: CredentialStore;
    constructor(root: string) { this.store = new CredentialStore(root); }
    private readKey(data: Record<string, unknown>) {
        const value = data.deepgram;
        return value === undefined || value === "" ? "" : cleanKey(value);
    }
    key() { return this.readKey(this.store.read()); }
    private preferences(data: Record<string, unknown>) {
        return loadConfiguration({
            file: 'settings/api-keys.json', subsystem: 'Deepgram', recovery: restoreAndRestart, status: 500,
        }, () => data.deepgramPreferences, value => {
            if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw Error();
            const { language = 'ru', diarize = false } = (value ?? {}) as Record<string, unknown>;
            if (typeof language !== 'string' || !deepgramLanguages.includes(language) || typeof diarize !== 'boolean') throw Error();
            return { language, diarize };
        });
    }
    connection() {
        const data = this.store.read();
        return { apiKey: this.readKey(data), ...this.preferences(data) };
    }
    private describe(data: Record<string, unknown>) {
        return { configured: !!this.readKey(data), ...this.preferences(data), languages: deepgramLanguages };
    }
    metadata() { return this.describe(this.store.read()); }
    save(apiKey: unknown) { return this.update({ apiKey }); }
    update(value: unknown) {
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
            !Object.keys(value).length || Object.keys(value).some(key => !['apiKey', 'language', 'diarize'].includes(key)))
            throw new AppError(400, 'Invalid Deepgram settings.');
        const { apiKey, language, diarize } = value as Record<string, unknown>;
        if (Object.hasOwn(value, 'language') && (typeof language !== 'string' || !deepgramLanguages.includes(language)))
            throw new AppError(400, 'Choose a supported Deepgram language.');
        if (Object.hasOwn(value, 'diarize') && typeof diarize !== 'boolean')
            throw new AppError(400, 'Choose whether to enable speaker diarization.');
        const data = this.store.read();
        const preferences = this.preferences(data);
        const next = { ...data,
            ...(Object.hasOwn(value, 'apiKey') && { deepgram: cleanKey(apiKey) }),
            ...(language === undefined && diarize === undefined ? {} : {
                deepgramPreferences: { language: language ?? preferences.language, diarize: diarize ?? preferences.diarize },
            }),
        };
        const metadata = this.describe(next);
        this.store.write(next);
        return metadata;
    }
    remove() {
        const next = { ...this.store.read(), deepgram: '' };
        const metadata = this.describe(next);
        this.store.write(next);
        return metadata;
    }
}
export { checkDeepgram } from '../../providers/stt/deepgram/check';
