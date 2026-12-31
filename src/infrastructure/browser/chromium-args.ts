/**
 * Derived from Vexa (Vexa-ai/vexa), licensed under Apache-2.0.
 * Upstream revision: f1a62fbbdfd2c98cb162582d82c31fe8102acc89
 * Upstream file: core/meetings/modules/remote-browser/src/args.ts
 * Modified by Meeting Assistant to update module documentation.
 */
/** Chromium launch flags. The worker combines the authenticated flags with the Zoom join flags. */
// Retained upstream debug options. Neither login nor recording uses getBrowserSessionArgs.
export const CDP_DEBUG_ARGS = [
  '--remote-debugging-port=9222',
  '--remote-debugging-address=0.0.0.0',
  '--remote-allow-origins=*',
];

/**
 * Browser args for authenticated bot mode (persistent context with stored cookies).
 * Minimal, clean flags — aggressive flags like --disable-web-security and
 * --ignore-certificate-errors trigger Google's bot detection and cause "You can't
 * join this video call" blocks.
 */
export function getAuthenticatedBrowserArgs(): string[] {
  return [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--disable-infobars',
    '--disable-gpu',
    '--disable-features=IsolateOrigins,site-per-process',
    '--disable-site-isolation-trials',
    '--in-process-gpu',
    '--use-fake-ui-for-media-stream',
    '--use-file-for-fake-video-capture=/dev/null',
    '--disable-features=VizDisplayCompositor',
    '--password-store=basic',
  ];
}

/**
 * Browser args for interactive browser-session mode (VNC + CDP).
 * No incognito, no fake media — a human interacts via VNC, an agent via CDP.
 */
export function getBrowserSessionArgs(): string[] {
  return [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--use-fake-ui-for-media-stream',
    '--start-maximized',
    '--window-size=1920,1080',
    '--window-position=0,0',
    ...CDP_DEBUG_ARGS,
    '--password-store=basic',
  ];
}
