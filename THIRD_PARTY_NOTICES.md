# Third-party code

`third-party/vexa/` contains code from [Vexa-ai/vexa](https://github.com/Vexa-ai/vexa/tree/f1a62fbbdfd2c98cb162582d82c31fe8102acc89) under the [Apache License 2.0](LICENSE). Meeting Assistant uses this code to launch Chromium, join and leave Zoom meetings, monitor admission and removal, and handle MediaRecorder chunks. The upstream files come from `core/meetings/modules/<module>/src/` for the `join`, `record-chunker` and `remote-browser` modules. Dependencies retain their own licenses.

Browser runtime additionally derives from core/meetings/modules/remote-browser/src/{browser,args}.ts and core/meetings/modules/join/src/browser-args.ts at the same revision. The S3/session-store dependency is removed; each local worker owns an ephemeral profile that is deleted after browser close.

## Modified upstream files

The following files differ from upstream revision `f1a62fbbdfd2c98cb162582d82c31fe8102acc89` and carry modification notices in their headers:

| Local file | Changes |
| --- | --- |
| `third-party/vexa/join/zoom/admission.ts` | Distinguish authentication-only admission gates from retryable browser bot blocks. |
| `third-party/vexa/join/zoom/join.ts` | Apply the requested display name before joining with a signed-in Zoom account when the name field is editable. |
| `third-party/vexa/join/zoom/leave.ts` | Dismiss the missing-microphone advisory without joining or unmuting audio. |
| `third-party/vexa/join/zoom/removal.ts` | Report Zoom connection failures through the removal callback. |
| `third-party/vexa/join/_host.ts` | Redact credentials from structured logs; update the redaction utility import for the modular architecture (no logging behavior change). |
| `third-party/vexa/join/shared/escalation.ts` | Disable VNC startup and report the need for manual admission help. |
| `third-party/vexa/record-chunker/index.ts` | Drain pending audio writes before finalization; reject a configurable finalization timeout. |
| `third-party/vexa/remote-browser/browser.ts` | Remove the upstream session-store dependency and require a caller-owned profile directory. |

`third-party/vexa/join/zoom/name.ts` is a local helper for editing the pre-join display name. The six other TypeScript files match the pinned upstream revision.

The upstream revision has no root or relevant module `NOTICE` file. Its unrelated `core/agent/workspace-seeds/finos/NOTICE` belongs to a component not included here. Existing notices in the copied source files are preserved.

The Docker image includes this document and `LICENSE` in `/app/`.
