import { chromiumEnvironment } from "../infrastructure/recording-environment";
import type { ZoomState } from "../infrastructure/settings/zoom-settings";
import { hydrateSession, verifyContext } from "../providers/meeting/zoom/authentication";
import { AdmissionError } from "../../third-party/vexa/join/shared/admission";
import { launchPersistentBrowser } from "../../third-party/vexa/remote-browser/browser";
import { getAuthenticatedBrowserArgs } from "../../third-party/vexa/remote-browser/args";
import { getJoinBrowserArgs } from "../../third-party/vexa/join/browser-args";
import { createProfile } from "./profiles";
import type { Page } from "playwright";
export async function launchZoomBrowser(state?: ZoomState, onAuthFailure?: (page: Page) => Promise<void>) {
  const profile = createProfile();
  let owned: Awaited<ReturnType<typeof launchPersistentBrowser>> | undefined;
  try {
    const { context, page } = owned = await launchPersistentBrowser({
      dataDir: profile.path,
      env: chromiumEnvironment(),
      args: [...getAuthenticatedBrowserArgs(), ...getJoinBrowserArgs().filter(arg => !state || arg !== "--incognito")],
    });
    if (state) {
      await hydrateSession(context, state);
      if (!await verifyContext(context, onAuthFailure)) throw new AdmissionError('auth_session_missing', 'Zoom sign-in required. Reconnect your account in Settings.');
    }
    return {
      context,
      page,
      async close() {
        try {
          await context.close();
        } finally {
          profile.close();
        }
      },
    };
  } catch (e) {
    await owned?.context.close().catch(() => {});
    profile.close();
    throw e;
  }
}
