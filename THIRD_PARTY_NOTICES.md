# Third-party code

## Vexa

Meeting Assistant includes code from [Vexa-ai/vexa](https://github.com/Vexa-ai/vexa) at [revision `f1a62fbbdfd2c98cb162582d82c31fe8102acc89`](https://github.com/Vexa-ai/vexa/tree/f1a62fbbdfd2c98cb162582d82c31fe8102acc89) under the [Apache License 2.0](LICENSE). Dependencies retain their own licenses.

Upstream paths below are relative to `core/meetings/modules/`. Local paths are relative to the Meeting Assistant repository root. All listed files were relocated. Meeting Assistant updated local imports and comments where needed and retained modification notices. The table also describes changes made before integration.

| Upstream file | Local file | Meeting Assistant changes |
| --- | --- | --- |
| `remote-browser/src/browser.ts` | `src/infrastructure/browser/chromium.ts` | Removed the S3/session store. The caller supplies the temporary profile directory and Chromium environment and owns cleanup. |
| `remote-browser/src/args.ts` | `src/infrastructure/browser/chromium-args.ts` | Updated comments about launch and debug options. |
| `join/src/browser-args.ts` | `src/providers/meeting/zoom/join/browser-args.ts` | Updated comments about the worker and locale. |
| `join/src/_host.ts` | `src/providers/meeting/zoom/join/host.ts` | Redacted credentials in structured logs and updated the redaction import. |
| `join/src/shared/admission.ts` | `src/providers/meeting/zoom/join/admission-error.ts` | Documented the shared error class used by Zoom and the worker. |
| `join/src/shared/escalation.ts` | `src/providers/meeting/zoom/join/escalation.ts` | Disabled VNC startup and reported the need for manual admission help. |
| `join/src/zoom/admission.ts` | `src/providers/meeting/zoom/join/admission.ts` | Distinguished authentication gates from retryable browser bot blocks. |
| `join/src/zoom/join.ts` | `src/providers/meeting/zoom/join/join.ts` | Applied the requested display name to an editable field before joining with a signed-in account. |
| `join/src/zoom/leave.ts` | `src/providers/meeting/zoom/join/leave.ts` | Dismissed the missing-microphone advisory without joining or unmuting audio. |
| `join/src/zoom/removal.ts` | `src/providers/meeting/zoom/join/removal.ts` | Reported connection failures through the removal callback. |
| `join/src/zoom/selectors.ts` | `src/providers/meeting/zoom/join/selectors.ts` | Updated the selector scope comment. |
| `record-chunker/src/index.ts` | `src/worker/capture/record-chunker.ts` | Drained pending audio writes before finalization and rejected a configurable drain timeout. |
| `join/src/zoom/join.test.ts` | `tests/providers/meeting/zoom/join.test.ts` | Updated test imports and run instructions. |
| `join/src/zoom/admission.test.ts` | `tests/providers/meeting/zoom/admission.test.ts` | Updated test imports and run instructions. |

Meeting Assistant authored `src/providers/meeting/zoom/join/name.ts`, the helper for editing the pre-join display name.

The upstream revision has no root or relevant module `NOTICE` file. Its unrelated `core/agent/workspace-seeds/finos/NOTICE` belongs to a component not included here. Existing notices in the copied source files are preserved.

The Docker image includes this document and `LICENSE` in `/app/`.
