/**
 * Derived from Vexa (Vexa-ai/vexa), licensed under Apache-2.0.
 * Upstream revision: f1a62fbbdfd2c98cb162582d82c31fe8102acc89
 * Upstream file: core/meetings/modules/join/src/shared/admission.ts
 * Modified by Meeting Assistant to update module documentation.
 */
/**
 * Typed admission outcome shared by Zoom and the recording worker.
 *
 * denial               — a moderator/host explicitly rejected the bot from the lobby/waiting room.
 * lobby_timeout        — the bot stayed in the lobby/waiting state past the admission timeout.
 * join_failure         — the bot never reached the lobby / no admission signal ever appeared.
 * auth_session_missing — authenticated mode found a signed-out browser profile (the guest lobby
 *                        rendered); the profile is dead, so a re-spawn can never succeed.
 *
 * The worker checks this class with instanceof when deciding whether to retry.
 */
export type AdmissionOutcome = "denial" | "lobby_timeout" | "join_failure" | "auth_session_missing";

export class AdmissionError extends Error {
  readonly outcome: AdmissionOutcome;
  constructor(outcome: AdmissionOutcome, message: string) {
    super(message);
    this.name = "AdmissionError";
    this.outcome = outcome;
  }
}
