import { AppError } from '../../../core/meetings/types';
import { ZoomSettings, ZoomState } from '../../../infrastructure/settings/zoom-settings';
import { createLoginBrowser } from './login-browser';
import type { LoginDriver, BrowserInput } from './types';
export type { LoginDriver, BrowserInput } from './types';
type Status = 'not_connected' | 'connecting' | 'action_required' | 'connected' | 'sign_in_required' | 'error';
function inBrowserViewport(x: number, y: number): boolean {
    return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < 1280 && y < 900;
}
export class ZoomConnection {
    private settings: ZoomSettings;
    private active?: LoginDriver;
    private generation = 0;
    private timer?: NodeJS.Timeout;
    private deadline?: NodeJS.Timeout;
    private transient?: {
        status: Status;
        message: string;
        email: string;
    };
    private busy = false;
    private checking = false;
    private operations: Promise<unknown> = Promise.resolve();
    private submittedCredentials?: {
        password?: string;
        submittedAt: number;
        actionRequired?: boolean;
    };
    constructor(root: string, private factory: (state?: ZoomState) => Promise<LoginDriver> = createLoginBrowser, private timing = { pollMs: 3000, timeoutMs: 900000 } as {
        pollMs?: number;
        timeoutMs?: number;
        actionWaitMs?: number;
    }) {
        this.settings = new ZoomSettings(root);
    }
    metadata() {
        const value = this.transient || this.settings.metadata(), saved = this.settings.recoveryAccount();
        return { ...value, passwordSaved: !!saved && saved.email.toLowerCase() === value.email.toLowerCase(), browserAvailable: !!this.active && !this.checking };
    }
    private clearTimers() { clearTimeout(this.timer); clearTimeout(this.deadline); }
    async cancel() {
        this.generation++;
        this.clearTimers();
        this.transient = undefined;
        this.checking = false;
        this.submittedCredentials = undefined;
        const active = this.active;
        this.active = undefined;
        await active?.close();
    }
    async disconnect() { const closing = this.cancel(); this.settings.disconnect(); await closing; }
    async close() { await this.cancel(); }
    connect(input: {
        email?: unknown;
        password?: unknown;
    }) {
        if (typeof input.email !== 'string' || input.email.length > 254 || !/^\S+@\S+\.\S+$/.test(input.email.trim()) ||
            (input.password !== undefined && (typeof input.password !== 'string' || input.password.length > 1024)))
            throw new AppError(400, 'Enter your Zoom email and password.');
        if (this.active || this.transient?.status === 'connecting')
            throw new AppError(409, 'Finish or cancel the current Zoom connection first.');
        const email = input.email.trim(), saved = this.settings.recoveryAccount();
        const password = input.password || (saved?.email.toLowerCase() === email.toLowerCase() ? saved.password : undefined);
        if (typeof password !== 'string' || !password)
            throw new AppError(400, 'Enter your Zoom email and password.');
        const generation = ++this.generation;
        this.transient = { status: 'connecting', message: 'Signing in to Zoom…', email };
        // Persist credentials only after Zoom confirms a successful sign-in.
        void this.openLogin(generation, email, password);
        return this.metadata();
    }
    private async openLogin(g: number, email: string, password: string) {
        let browser: LoginDriver | undefined;
        try {
            browser = await this.factory();
            if (g !== this.generation) {
                await browser.close();
                return;
            }
            this.active = browser;
            const credentials = this.submittedCredentials = { password, submittedAt: Date.now() } as {
                password?: string;
                submittedAt: number;
                actionRequired?: boolean;
            };
            this.deadline = setTimeout(() => void this.fail(g, 'Sign-in timed out. Connect again.'), this.timing.timeoutMs ?? 900000);
            this.deadline.unref();
            try {
                await browser.start(email, password);
            }
            catch {
                credentials.password = undefined;
                credentials.actionRequired = true;
                if (g === this.generation)
                    this.transient = { status: 'action_required', message: 'Complete sign-in in the browser, or cancel and correct your credentials.', email };
            }
            credentials.submittedAt = Date.now();
            if (g === this.generation)
                await this.observe(g, email, credentials);
            password = '';
        }
        catch {
            password = '';
            await this.fail(g, 'Could not open the Zoom sign-in browser. Try again.');
        }
    }
    private async fail(g: number, message: string, accountIsCurrent?: () => boolean) {
        if (g !== this.generation)
            return;
        const email = this.transient?.email || '';
        const cancelledGeneration = this.generation + 1;
        await this.cancel();
        if (this.generation !== cancelledGeneration)
            return;
        try {
            if (accountIsCurrent && !accountIsCurrent())
                return;
        }
        catch {
            // An unreadable account is still a failure of the check.
        }
        this.transient = { status: 'error', message, email };
    }
    private async observe(g: number, email: string, credentials: {
        password?: string;
        submittedAt: number;
        actionRequired?: boolean;
    }) {
        const browser = this.active;
        if (g !== this.generation || !browser)
            return;
        try {
            if (await browser.verify()) {
                const state = await browser.state();
                if (g !== this.generation)
                    return;
                this.settings.save(email, state, credentials.password ?? null);
                await this.cancel();
                return;
            }
            const problem = await browser.problem();
            if (g !== this.generation)
                return;
            if (problem)
                credentials.password = undefined;
            const challenge = await browser.requiresAction?.() ?? true;
            if (g !== this.generation)
                return;
            const needsAction = !!problem || credentials.actionRequired || challenge || Date.now() - credentials.submittedAt >= (this.timing.actionWaitMs ?? 20000);
            this.transient = needsAction
                ? { status: 'action_required', email, message: problem || 'Complete sign-in in the browser. Zoom may request a verification code or CAPTCHA.' }
                : { status: 'connecting', email, message: 'Verifying your Zoom session…' };
            this.timer = setTimeout(() => void this.observe(g, email, credentials), this.timing.pollMs ?? 3000);
            this.timer.unref();
        }
        catch {
            await this.fail(g, 'The Zoom sign-in browser closed or became unavailable. Connect again.');
        }
    }
    check() {
        if (this.active || this.transient?.status === 'connecting')
            throw new AppError(409, 'Finish or cancel sign-in first.');
        const current = this.settings.accountGuard();
        const state = this.settings.session();
        if (!state)
            throw new AppError(409, 'Connect a Zoom account first.');
        const g = ++this.generation, email = this.settings.metadata().email;
        this.checking = true;
        this.transient = { status: 'connecting', email, message: 'Checking your Zoom session…' };
        void (async () => {
            let browser: LoginDriver | undefined;
            try {
                browser = await this.factory(state);
                if (g !== this.generation)
                    return;
                this.active = browser;
                const valid = await browser.verify();
                const refreshed = valid ? await browser.state() : undefined;
                if (g !== this.generation)
                    return;
                if (current()) {
                    if (refreshed)
                        this.settings.save(email, refreshed);
                    else
                        this.settings.markExpired();
                }
                await this.cancel();
            }
            catch {
                await this.fail(g, 'Could not check Zoom. Try again when the connection is available.', current);
            }
            finally {
                await browser?.close().catch(() => { });
            }
        })();
        return this.metadata();
    }
    private browser() {
        if (!this.active || this.checking)
            throw new AppError(409, 'No active Zoom sign-in browser.');
        return this.active;
    }
    async frame() {
        const browser = this.browser();
        if (this.busy)
            throw new AppError(409, 'Browser is busy.');
        this.busy = true;
        try {
            const frame = await browser.frame();
            if (frame.length > 3000000)
                throw new AppError(413, 'Browser image is too large.');
            return frame;
        }
        catch (error) {
            if (browser !== this.active)
                throw new AppError(409, 'No active Zoom sign-in browser.');
            throw error;
        }
        finally {
            this.busy = false;
        }
    }
    async input(action: unknown) {
        const a = action as BrowserInput;
        if (!a || (a.type === 'click' ? !inBrowserViewport(a.x, a.y) :
            a.type === 'drag' ? !inBrowserViewport(a.x, a.y) || !inBrowserViewport(a.toX, a.toY) :
            a.type === 'text' ? typeof a.text !== 'string' || !a.text || a.text.length > 4096 :
                a.type === 'key' ? typeof a.key !== 'string' || !(/^(Tab|Shift\+Tab|Enter|Escape|Backspace|Delete|Arrow(Left|Right|Up|Down)|Home|End|Space|ControlOrMeta\+[acvx])$/.test(a.key)) :
                    a.type === 'scroll' ? !Number.isFinite(a.deltaY) || Math.abs(a.deltaY) > 2000 : true))
            throw new AppError(400, 'Invalid browser input.');
        const browser = this.browser();
        const job = this.operations.then(async () => {
            if (browser !== this.active)
                throw new AppError(409, 'No active Zoom sign-in browser.');
            const result = await browser.input(a);
            if (browser === this.active && result?.credentialsChanged && this.submittedCredentials)
                this.submittedCredentials.password = undefined;
        });
        this.operations = job.catch(() => { });
        await job;
    }
}
