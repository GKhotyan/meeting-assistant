import type { BrowserContext } from 'playwright';
import { CredentialStore } from '../security/credential-store';
import { AppError } from '../../core/meetings/types';
import { ConfigurationLoadError, loadConfiguration } from '../../core/configuration-load';
import { randomUUID } from 'node:crypto';
export type ZoomState = Awaited<ReturnType<BrowserContext['storageState']>>;
export const zoomHost = (hostname: string) => hostname === 'zoom.us' || hostname.endsWith('.zoom.us');
export function validateZoomState(value: unknown): ZoomState {
    const s = value as ZoomState;
    if (!s || !Array.isArray(s.cookies) || !s.cookies.length || !Array.isArray(s.origins) || JSON.stringify(s).length > 2000000)
        throw new AppError(400, 'Invalid Zoom session. Reconnect your account.');
    for (const c of s.cookies) {
        if (!c || !zoomHost(c.domain?.replace(/^\./, '') || '') || typeof c.name !== 'string' || !c.name || typeof c.value !== 'string' ||
            typeof c.path !== 'string' || !c.path.startsWith('/') || typeof c.expires !== 'number' || !Number.isFinite(c.expires) ||
            typeof c.httpOnly !== 'boolean' || typeof c.secure !== 'boolean' || !['Strict', 'Lax', 'None'].includes(c.sameSite))
            throw new AppError(400, 'Invalid Zoom session cookie.');
    }
    for (const o of s.origins) {
        let url: URL;
        try {
            url = new URL(o.origin);
        }
        catch {
            throw new AppError(400, 'Invalid Zoom session origin.');
        }
        if (url.protocol !== 'https:' || !zoomHost(url.hostname) || url.origin !== o.origin || !Array.isArray(o.localStorage) ||
            o.localStorage.some(e => !e || typeof e.name !== 'string' || typeof e.value !== 'string'))
            throw new AppError(400, 'Invalid Zoom session origin.');
    }
    return structuredClone(s);
}
type SavedAccount = {
    email: string;
    state?: ZoomState;
    expired?: boolean;
    password?: string;
    revision?: string;
};
export type RecoveryAccount = SavedAccount & {
    password: string;
};
const zoomSource = {
    file: 'settings/api-keys.json', subsystem: 'Zoom account', status: 400,
    recovery: 'Restore settings/api-keys.json and secrets/master.key from backup.',
};

export class ZoomSettings {
    private store: CredentialStore;
    constructor(root: string) { this.store = new CredentialStore(root); }
    private account() {
        return loadConfiguration(zoomSource, () => this.store.read().zoom, value => {
            if (value === undefined) return;
            const account = value as SavedAccount | null;
            if (!account || typeof account.email !== 'string' || account.email.length > 254 || !/^\S+@\S+\.\S+$/.test(account.email) ||
                (account.expired !== undefined && typeof account.expired !== 'boolean') ||
                (account.password !== undefined && typeof account.password !== 'string') ||
                (account.revision !== undefined && typeof account.revision !== 'string'))
                throw Error();
            return account;
        });
    }
    metadata() {
        const a = this.account();
        return { status: !a ? 'not_connected' : a.expired ? 'sign_in_required' : 'connected', email: a?.email || '' };
    }
    session(): ZoomState | undefined {
        const a = this.account();
        if (!a)
            return;
        if (a.expired)
            throw new AppError(409, 'Zoom sign-in required. Reconnect your account in Settings.');
        try { return validateZoomState(a.state); }
        catch { throw new ConfigurationLoadError(zoomSource, 'Invalid configuration'); }
    }
    connectionSession(): ZoomState | undefined {
        if (this.account()?.expired && this.recoveryAccount())
            return;
        return this.session();
    }
    recoveryAccount(): RecoveryAccount | undefined {
        const a = this.account();
        return a && typeof a.password === 'string' && a.password ? a as RecoveryAccount : undefined;
    }
    accountGuard() {
        const snapshot = this.account();
        return () => !!snapshot && this.isCurrent(snapshot);
    }
    isCurrent(account: SavedAccount) { return JSON.stringify(this.account()) === JSON.stringify(account); }
    saveRecovered(account: RecoveryAccount, state: ZoomState) {
        if (!this.isCurrent(account))
            return false;
        this.save(account.email, state, account.password);
        return true;
    }
    save(email: string, state: ZoomState, password?: string | null) {
        if (typeof email !== 'string' || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email))
            throw new AppError(400, 'Enter a valid email address.');
        const validated = validateZoomState(state);
        if (password !== undefined && password !== null && (typeof password !== 'string' || !password || password.length > 1024))
            throw new AppError(400, 'Enter a valid Zoom password.');
        const previous = this.account();
        const savedPassword = password === null ? undefined : password ?? (previous?.email === email ? previous.password : undefined);
        this.store.write({ ...this.store.read(), zoom: { email, state: validated, ...(savedPassword ? { password: savedPassword } : {}), revision: randomUUID() } });
    }
    markExpired() {
        const a = this.account();
        if (a)
            this.store.write({ ...this.store.read(), zoom: { email: a.email, ...(a.password ? { password: a.password } : {}), expired: true, revision: randomUUID() } });
    }
    disconnect() {
        const value = this.store.read();
        delete value.zoom;
        this.store.write(value);
    }
}
