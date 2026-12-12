import { randomUUID } from 'node:crypto';
import { AppError } from '../../core/meetings/types';
import { cleanKey } from '../security/api-key';
import { CredentialStore } from '../security/credential-store';

interface ModelFields {
    name: string;
    baseUrl: string;
    model: string;
}

interface StoredModel extends ModelFields {
    id: string;
    apiKey?: string;
    connectionRevision?: string;
}

export const compatibleModelId = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const validId = new RegExp(`^${compatibleModelId}$`);
const storageKey = 'openAICompatibleModels';

export function isCompatibleModelId(value: unknown): value is string {
    return typeof value === 'string' && validId.test(value);
}

function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new AppError(400, 'Enter the OpenAI-compatible model settings.');
    return value as Record<string, unknown>;
}

function baseUrl(value: unknown): string {
    try {
        if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value.trim()) || /[?#\\\x00-\x1f\x7f]/.test(value))
            throw Error();
        const url = new URL(value.trim());
        if (url.username || url.password)
            throw Error();
        return url.href.replace(/\/+$/, '');
    } catch {
        throw new AppError(400, 'Enter an HTTP or HTTPS API base URL without credentials, a query, or a fragment.');
    }
}

function fields(input: Record<string, unknown>): ModelFields {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name))
        throw new AppError(400, 'Enter a display name of up to 80 characters.');
    return { name, ...connectionFields(input) };
}

function connectionFields(input: Record<string, unknown>) {
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (!model || model.length > 128 || /[\x00-\x1f\x7f]/.test(model))
        throw new AppError(400, 'Enter a model ID of up to 128 characters.');
    return { baseUrl: baseUrl(input.baseUrl), model };
}

function connectionKey(value: unknown, url: string, current?: StoredModel) {
    if (value === null) return undefined;
    if (value !== undefined && value !== '') return cleanKey(value);
    return url === current?.baseUrl ? current.apiKey : undefined;
}

function metadata({ id, name, baseUrl, model, apiKey }: StoredModel) {
    return { id, name, baseUrl, model, hasApiKey: apiKey !== undefined };
}

export class CompatibleModelSettings {
    private readonly store: CredentialStore;

    constructor(root: string) {
        this.store = new CredentialStore(root);
    }

    private readModels(data: Record<string, unknown>): StoredModel[] {
        const stored = data[storageKey];
        if (stored === undefined) return [];
        try {
            if (!Array.isArray(stored)) throw Error();
            const ids = new Set<string>();
            return stored.map(entry => {
                const input = object(entry);
                const { id, connectionRevision } = input;
                if (typeof id !== 'string' || !validId.test(id) || ids.has(id)) throw Error();
                if (connectionRevision !== undefined && !isCompatibleModelId(connectionRevision)) throw Error();
                ids.add(id);
                return { id, ...fields(input), connectionRevision, apiKey: input.apiKey === undefined ? undefined : cleanKey(input.apiKey) };
            });
        } catch {
            throw new AppError(409, 'Stored OpenAI-compatible models are damaged. Restore settings/api-keys.json and secrets/master.key from backup.');
        }
    }

    list() {
        return { models: this.readModels(this.store.read()).map(metadata) };
    }

    summaryOptions(data: Record<string, unknown>) {
        return Object.fromEntries(this.readModels(data).map(({ id, name, model }) =>
            [id, { name, model, effort: 'default' as const, configured: true }]));
    }

    profiles() {
        return this.readModels(this.store.read());
    }

    connectionRevisions() {
        // Existing profiles have a stable initial revision until their URL changes.
        return new Map(this.profiles().map(({ id, connectionRevision }) => [id, connectionRevision ?? id]));
    }

    connection(id: string | undefined, value: unknown) {
        const input = object(value);
        const options = connectionFields(input);
        const current = id ? this.readModels(this.store.read()).find(model => model.id === id) : undefined;
        if (id && !current)
            throw new AppError(404, 'OpenAI-compatible model not found.');
        return { ...options, apiKey: connectionKey(input.apiKey, options.baseUrl, current) };
    }

    save(id: string | undefined, value: unknown) {
        const input = object(value);
        const options = fields(input);
        const data = this.store.read();
        const models = this.readModels(data);
        const current = models.find(model => model.id === id);
        if (id && !current)
            throw new AppError(404, 'OpenAI-compatible model not found.');
        if (models.some(model => model.id !== id && model.name.toLowerCase() === options.name.toLowerCase()))
            throw new AppError(409, 'An OpenAI-compatible model with this display name already exists.');
        const saved: StoredModel = {
            id: id ?? randomUUID(), ...options,
            apiKey: connectionKey(input.apiKey, options.baseUrl, current),
            connectionRevision: current?.baseUrl === options.baseUrl ? current.connectionRevision : randomUUID(),
        };
        data[storageKey] = current ? models.map(model => model.id === id ? saved : model) : [...models, saved];
        this.store.write(data);
        return metadata(saved);
    }

    remove(id: string) {
        const data = this.store.read();
        const models = this.readModels(data);
        const remaining = models.filter(model => model.id !== id);
        if (remaining.length === models.length)
            throw new AppError(404, 'OpenAI-compatible model not found.');
        data[storageKey] = remaining;
        this.store.write(data);
    }
}
