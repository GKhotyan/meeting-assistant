# Developing built-in plugins

Plugin API version: **1**. Plugins are reviewed TypeScript source shipped with Meeting Assistant, not external binaries. “Enable” activates installed repository code; it never downloads or installs a package. This API does not promise compatibility with arbitrary external code. Additive optional contract changes can stay in v1; breaking changes require an API-version increment, migration notes and tests for every built-in plugin.

## Structure and registration

Use `src/plugins/transcript-statistics` as the working example:

```text
transcript-statistics/
  manifest.ts
  backend/index.ts
  frontend/index.js
  README.md
```

Import application contracts exclusively from `src/plugin-sdk`. Do not import Controller, Scheduler, Transcriptions, Summaries, Plugin Manager, CredentialStore, worker code or another plugin. Register the exported `Plugin` object in `src/plugins/index.ts`. If it has a browser contribution, register its fixed loader in `public/core/plugins.js`, build its local ESM bundle in `package.json`, and allowlist that asset in the HTTP server. No arbitrary user-supplied module paths or URLs are accepted.

A manifest declares `id`, `name`, `version`, `description`, `enabledByDefault`, `pluginApiVersion`, `capabilities`, and `uiContributions`. IDs use lowercase words separated by hyphens, beginning with a letter, at most 80 characters. IDs must be unique, stable and safe for paths/URLs. No credentials belong in metadata. Dependencies can be declared in the contract, but nonempty dependencies are currently rejected rather than implicitly resolved. Corrupt or unreadable state disables all plugins with a catalog recovery error while Core remains available; toggles cannot overwrite the damaged file. Missing plugin state always means disabled; the built-in reference explicitly declares disabled by default.

## Lifecycle and context

Optional `activate`, `deactivate`, and `validateConfiguration` receive PluginContext and AbortSignal. Implement idempotent activation/deactivation, honor cancellation and release listeners/timers. Manager exposes activation status in its catalog; activation failures are sanitized, remain visible and do not stop core operations. A failed enabled plugin can be disabled and re-enabled to retry after configuration is fixed.

Context provides safe meeting metadata (ID, name, status and creation timestamp), completed transcript snapshots, completed summary snapshots, scoped nonsecret settings, scoped JSON storage and logging. Snapshot objects are detached/frozen and do not offer mutation operations. Ready-data getters return undefined when no successful result exists. Retained successful results remain readable during a replacement or after its failure. Meeting getters reveal no Zoom URLs or account details. Scoped writes stay under `data/plugins/<id>/`; keys are single safe path segments. Do not put credentials in this storage or settings.

The logger accepts only typed lifecycle/operation event names and records plugin identity; it rejects arbitrary payloads to prevent accidental secret logging. Context access is a code-level boundary for reviewed plugins, not a runtime sandbox against malicious code with Node imports. Future secret-bearing integrations require an explicit narrow secure adapter; plugins never receive the entire credential store.

## Events

Implement `onEvent(event, context, signal)` for `meeting.created`, `meeting.started`, `meeting.completed`, `transcript.completed`, or `summary.generated`. Events contain only type, meeting ID and occurrence time; fetch safe completed data through context. Notifications follow successful persistence. Delivery is in-process, best effort and non-durable. There is no replay, exactly-once guarantee or automatic retry. Handlers should be idempotent when integrating with external systems. Disabled plugins receive no new calls; an already running call must observe its abort signal cooperatively.

## Summary context hook

`beforeSummaryGeneration(meetingId, context, signal)` returns fragments `{source, content, links?}`. Manager supplies the actual plugin ID; a plugin cannot impersonate another source. Execution is in sorted plugin-ID order with a cooperative 3-second deadline per plugin. Errors/timeouts are isolated. A result from an activation that was disabled or replaced while awaiting is ignored.

Manager returns a `SummaryContext` envelope with attributed fragments and explicit omission/failure warnings. It filters individual source/content size and bounds aggregate context. Core independently checks the serialized size (16 KiB including metadata), uses only spare room after reserving full transcript parts, and records omitted-context warnings. Accepted fragments are JSON-encoded untrusted user-message data, not system instructions. Accepted source content and links are saved in summary provenance. Never use this hook to mutate prompts, meetings or global state. Optional extension failures do not retry generation or cause extra paid requests. The reference Statistics plugin has no hook and adds no artificial content to real summaries; test plugins cover this mechanism.

## Routes and UI

A backend route declares a fixed lowercase path and a handler. In v1 these are read-only GET endpoints under `/api/plugins/<id>/<path>?meetingId=<id>`. The shared server first applies authentication and security checks; Manager checks registration, active state, allowlisted endpoint and accessible/valid meeting ID. Disabled functional endpoints return 409; unknown plugin/endpoint/meeting returns 404. Do not create another HTTP listener. New write routes require a deliberate contract/security extension.

Catalog: `GET /api/plugins`; item: `GET /api/plugins/:id`; toggle: `PUT /api/plugins/:id/enabled` with exactly `{"enabled":true}` or false. Provider configuration remains independent.

The only implemented UI contribution is `{type:'meeting-tab', id, title}`. Its URL uses `#meeting/<meeting-id>/plugin-<plugin-id>-<tab-id>`. The host creates/removes tabs and panels, implements keyboard navigation through the shared meeting tablist, performs controlled lazy imports and calls `mount({element, meetingId, api, signal})`. Return a cleanup function, remove all listeners/timers and ignore late asynchronous results after abort. Build DOM with textContent/DOM methods; never interpolate external content into innerHTML. The host returns an open disabled tab to Recording. Navigation entries, widgets, actions and plugin settings pages are future contracts, not implemented slots.

## Transcript Statistics walkthrough

Its backend reads only `context.transcripts.get(meetingId)`. It counts whitespace-separated words, segments and distinct valid nonnegative anonymous speaker IDs, and computes the min/max recognized segment range. It returns language, normalized STT provider and model. Missing speaker/timing/language data is null and displayed as Unavailable; no completed transcript returns `available:false`. Segment range is explicitly not meeting duration. Legacy provider-less Nova-3 data is normalized to Deepgram in the context adapter without modifying disk files.

Its frontend imports only when the active Statistics tab is opened. It calls its gated endpoint and renders read-only metrics. It uses no credentials, models, external requests, extra containers, hooks or scheduled work. Disabling removes the contribution but preserves state and files.

## Building a future Jira plugin

Create `src/plugins/jira` with its own manifest, backend and optional frontend. Start with read-only metadata/transcript/summary access through context. Design a narrow Jira credential adapter and explicit configuration contract before adding secrets. Use `summary.generated` for an optional notification/export workflow with its own deduplication and opt-in behavior; events alone cannot guarantee delivery. Use `beforeSummaryGeneration` only for bounded, attributed Jira source material. Register only required routes/contributions. Test failure isolation, disabled gating, source provenance, access checks and credential redaction. No Jira integration or automatic issue creation is included in this refactoring.

## Verification

Run `npm test` (recursive discovery), typecheck, build and `npm run test:browser` after the build. Browser checks use temporary data and a real local HTTP server; no Zoom meeting or paid API is contacted. Architecture tests prohibit internal/cross-plugin imports and static cycles. Add fixtures for missing data, unsafe paths/symlinks, lifecycle races, timeouts, backend auth/gating, navigation, reload and cleanup. Run the full suite when changing SDK contracts.

Future plugin secrets must use a per-plugin namespace such as `pluginSecrets[pluginId]` inside the existing encrypted CredentialStore document, supplied through a narrow server-created adapter. Preserve unrelated provider fields; never put these values into plugins.json, scoped plaintext storage or manifest metadata. No secret-bearing plugin is shipped in API v1.
