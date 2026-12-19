import { resolve } from 'node:path';

const system = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'] as const;
const display = ['DISPLAY', 'XAUTHORITY'] as const;
const desktop = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR'] as const;
const pulse = ['PULSE_SERVER', 'PULSE_COOKIE', 'PULSE_CLIENTCONFIG', 'PULSE_SINK', 'PULSE_SOURCE'] as const;

function select(source: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of names) {
        const value = source[name];
        if (value !== undefined) env[name] = value;
    }
    return env;
}

export function meetingWorkerEnvironment(source = process.env) {
    const env = select(source, [...system, ...display, ...desktop, ...pulse,
        'BOT_UI_LOCALE', 'PLAYWRIGHT_BROWSERS_PATH', 'FFMPEG']);
    const browserPath = env.PLAYWRIGHT_BROWSERS_PATH;
    // Match Playwright's relative-path resolution without inheriting npm's environment.
    if (browserPath && browserPath !== '0')
        env.PLAYWRIGHT_BROWSERS_PATH = resolve(source.INIT_CWD || process.cwd(), browserPath);
    return env;
}

export function chromiumEnvironment(loginDisplay?: string, source = process.env) {
    const env = select(source, [...system, ...display, ...desktop, ...pulse]);
    if (loginDisplay) {
        env.DISPLAY = loginDisplay;
        delete env.XAUTHORITY;
    }
    return env;
}

export function xvfbEnvironment(source = process.env) {
    return select(source, system);
}

export function ffmpegEnvironment(screen: boolean, source = process.env) {
    return select(source, screen ? [...system, ...display] : system);
}
