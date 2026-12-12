# Architecture

Meeting Assistant is an extensible, self-hosted AI meeting platform. Simple by default, powerful through plugins. It is a modular monolith: one repository, one application service, file-backed state, and one isolated recording worker per meeting. TypeScript, Node HTTP, vanilla browser JavaScript and Docker Compose remain the implementation stack.

```mermaid
flowchart TB
    UI[Core browser UI] --> HTTP[HTTP routes and shared security]
    HTTP --> Meetings[Core meetings and scheduling]
    HTTP --> STT[Core transcription jobs]
    HTTP --> Summary[Core summary orchestration]
    HTTP --> Manager[Plugin Manager]
    Composition[Server composition root] -. constructor injection .-> Meetings
    Composition -. registries .-> STT
    Composition -. registries .-> Summary
    Meetings --> Worker[Isolated recording worker]
    Worker --> Zoom[Zoom browser integration and Vexa adapters]
    STT --> Batch[Batch STT contract]
    Batch --> Deepgram[Deepgram]
    Summary --> LLM[LLM contract]
    LLM --> OpenAI[OpenAI]
    LLM --> Zai[z.ai]
    Meetings --> Events[Best-effort domain events]
    STT --> Events
    Summary --> Events
    Events --> Manager
    Summary --> Hooks[Bounded context hook]
    Hooks --> Manager
    Manager --> SDK[Plugin SDK and restricted context]
    SDK --> Statistics[Transcript Statistics]
    UI --> Host[Controlled lazy UI registry]
    Host --> StatisticsUI[Statistics meeting tab]
    Meetings --> Files[Local recordings and JSON snapshots]
    STT --> Files
    Summary --> Files
```

## Boundaries and assembly

`src/server/composition.ts` constructs credentials/settings adapters, registries, services and the manager. `server/plugin-context.ts` adapts internal readers to safe SDK snapshots and scoped operations. `src/server/main.ts` constructs the worker factory, Controller, Scheduler and HTTP server. `createApp` also supports server-level composition for isolated API tests. Dependencies are explicit constructor arguments. The small `DomainEvents` observer list decouples persisted lifecycle changes from optional extensions; it is not a broker.

Core owns business operations and persistence semantics. It imports provider interfaces, SDK event/hook data contracts and the pure credential-redaction utility. It does not import concrete STT/LLM/meeting providers, Plugin Manager, built-in plugins, HTTP routes, or CredentialStore. Recording retains its existing media/storage implementation. Providers can use shared security utilities and domain error types; they cannot import orchestration services. SDK contracts have no dependencies outside the SDK. Each built-in plugin imports only its own directory and the SDK. The explicit registry in `src/plugins/index.ts` is the only cross-plugin assembly point.

`tests/architecture.test.ts` walks TypeScript ASTs and checks these import rules and static cycles, including type imports. Browser code uses a separate, explicit import allowlist. No runtime package installation, arbitrary imports, eval, service discovery or DI framework is involved.

## Meeting lifecycle

Controller validates Zoom input, creates a named UUID recording directory and persists `session.json`. It launches the same IPC worker through `dist/src/worker/main.js`. The worker joins Zoom and records through Chromium, PulseAudio and FFmpeg. The browser capture bundle remains `dist/capture.js`, built from root `browser-entry.ts`. Connection retries, account recovery revision checks, attempt history, screenshots, file readiness, stop behavior and shutdown remain intact.

`meeting.created` follows initial persistence; `meeting.started` follows the first persisted recording state; `meeting.completed` follows a successful worker completion snapshot. Failed and interrupted meetings are not reported as completed. On restart unfinished sessions become interrupted rather than rejoining automatically. Scheduler retains persisted launch claims, missed-run handling and DST behavior.

## Batch transcription

Core validates a completed meeting, finalized audio, options and the single-job limit. The server injects the selected STT provider ID. Core opens the safe file and owns the stream and its cleanup. Deepgram implements streaming *upload of a completed file*, not live transcription. It owns request URL, Token authentication, Nova-3, diarization parameters, bounded response parsing and normalized segments.

The provider returns provider/model IDs, text, language, timed segments, optional anonymous speaker numbers and creation time. Core atomically saves the result before `transcript.completed`. Failure retains the prior successful result; interrupted requests require manual retry. Limits remain 2 GB audio, 11 minutes per request and 64 MiB response. Cancellation is a provider-call contract; there is no new cancellation HTTP endpoint.

A transcript with no `provider` is interpreted as Deepgram without rewriting its file. `model` is a string. Legacy and explicit Deepgram fingerprints are byte-for-byte compatible; other provider IDs participate in the hash.

## Summary pipeline

Core resolves the current linked schedule at generation time. Its summary model selection overrides the default in AI settings for both manual and automated jobs. Built-in providers use the scheduled model ID and reasoning effort. Selecting a saved OpenAI-compatible profile uses the connection and model configured in that profile. Prompts retain the existing recording and default fallbacks. Core snapshots provider, model, effort and credentials for the job, prepares complete transcript text plus anonymous speaker turns, checks limits and persists the processing marker. Optional hooks run before any paid request.

Core retains conservative UTF-8 byte budgeting, output/reasoning reserves, the 64-request ceiling, source splitting, sequential note extraction and recursive merging. Model-specific parameters and response parsing live in the LLM provider layer. Unknown models retain the conservative context/output fallback. Reasoning text, refusals, malformed responses and output exhaustion never replace a successful summary. `summary.generated` follows durable result persistence, and its handler can immediately read that result.

Additional context is JSON-encoded in a user message labelled untrusted source data. Core splits the transcript and groups notes using the base prompt and model budget. Screen timelines and Jira details are admitted in the final request. When an admitted source requests audio-relative transcript timings, Core adds timed excerpts if space remains. The combined supplementary input is limited to 16 KiB, including metadata. Time overlap helps identify topics, while the conversation determines which issues were discussed and what was decided. Accepted fragments and source links are saved as provenance. Omitted material produces a saved `contextWarnings` notice. Plugins do not initiate retries or paid generation.

## Schedule automation

`src/core/automation` validates ordered workflow settings, executes a snapshot of the saved steps after a linked scheduled recording completes, and records the outcome in `automation.json` beside the recording. The server composition connects it to finalized meeting events and the existing job services. Schedule owns saving the user's selection. The active plugin catalog supplies choices for the editor and an availability check before each step.

Automation is off by default. Overlapping recordings queue for processing in completion order while the server is running. The Jira step uses the saved Screen OCR timeline to fetch keys, titles, statuses and descriptions. Screen OCR contributes capture intervals and audio offsets when available. The final summary request receives this attributed context within the model budget. A run stops at the first unavailable or failed step, and its status is visible on the meeting. A persisted run prevents replay after restart or duplicate completion notifications. Changes to schedule configuration apply when the next workflow starts. There is no automatic replay of interrupted provider jobs or webhook deliveries.

## Plugin lifecycle and delivery

All code ships with the application. Missing `settings/plugins.json` means every plugin is disabled, regardless of manifest defaults. Enabled state persists independently of activation success; activation/configuration errors are sanitized and displayed without stopping core operations. Disabling keeps settings and generated data. Duplicate IDs, unsupported API versions, unsafe routes and unsupported dependency declarations fail registration.

Events and hooks run in plugin-ID order. Each call has a cooperative deadline (3 seconds by default) and error isolation. Timed-out promises have their results ignored; JavaScript execution is not sandboxed or preempted. Plugins must honor AbortSignal and clean up resources. A disabled plugin receives no new events/routes/hooks. Results from a hook or endpoint whose activation changed while awaiting are discarded.

Delivery is best effort, local and non-durable: no replay, exactly-once or crash delivery guarantee. An already running handler can overlap disable; cancellation is cooperative. Future integrations requiring durable delivery need their own idempotent outbox design rather than stronger claims about this bus.

## UI and HTTP

One HTTP server applies existing Basic Auth, CSP, Origin, Content-Type and body limits before all plugin routes. Catalog and toggle routes live under `/api/plugins`; functional routes must be explicitly registered. Meeting routes require a validated accessible `meetingId`. Settings routes are separately scoped and reuse the app’s write request checks. Disabled functional endpoints return 409. Provider metadata is separate at `/api/providers`, and settings remain independent of plugins.

The base `public/core/plugins.js` host renders catalog metadata and active meeting tabs. It uses fixed local ES-module loaders. No plugin bundle loads on an ordinary base page; opening an active Statistics tab loads its bundle. Disable removes its tab/panel and returns an open plugin page to Recording. Import/mount races are invalidated; unmount aborts pending work and invokes cleanup. The host also supports controls within active plugin settings cards. Server-evaluated tab availability can depend on saved meeting data.

## Data and security

The existing bind mounts, UUID-only folders, named folders, media sidecars and JSON formats are retained. New files are `settings/plugins.json` (version 1, activation and nonsecret settings) and `plugins/<id>/<key>.json`. Scoped storage validates each segment, rejects descendant symlinks, bounds JSON size, uses private file modes and random temporary files with atomic rename. It assumes one writer and a trusted administrator-owned data root; it is not a filesystem sandbox against a hostile local administrator or concurrent directory replacement.

AES-256-GCM credentials stay in `settings/api-keys.json` with `secrets/master.key`; preserve both in backups. No credential migration or new cipher format is introduced. Plugins receive no raw CredentialStore, worker controls, filesystem paths or mutable session objects. Snapshots are detached and read-only. The Jira plugin uses a narrowly scoped adapter for its encrypted connection settings and a read-only projection of confirmed issue keys from Screen OCR.

No new mandatory services or Docker socket mounts are added. Future heavy providers may use optional Compose profiles and explicit HTTP adapters; none are implemented here. External code is trusted, reviewed repository source, never downloaded or executed through the UI.

Settings → Storage removes finalized recording media listed in the meeting manifest and finalized recorder screenshots left by an interrupted worker. Manual previews expire after ten minutes and include file identities so a replacement is skipped. Automatic cleanup is off by default and stores its daily schedule and last result in `settings/storage-cleanup.json`. Both modes use the recording end time for retention. Meetings, transcripts, summaries, and OCR reports are kept.

**Delete recording** removes the entire meeting folder, including files added by another application. It also removes that meeting's Screen OCR report, AI Screen Analysis report and frame checkpoints, Jira issue snapshots and Jira update drafts. The host derives exact storage keys from the meeting ID and all supported Jira source IDs. This works with existing files and disabled plugins. No plugin activation, credentials or readable report is required. New meeting data formats must register their keys in `meetingDataKeys` in `src/plugins/index.ts`, including any legacy keys.

The host validates the selected paths before removing plugin files, then removes the recording folder. Missing keys are harmless. The two locations do not share a filesystem transaction. A failure can leave partial results. After fixing storage, retry deletion while the meeting is still listed. Check the disk manually if a partial folder removal left no readable session.

Project answers can contain information from multiple meetings. They stay in project history until deleted separately. Webhook delivery records have no automatic expiry. Unconfirmed delivery markers survive meeting deletion to preserve duplicate-send protection if a recording is restored. Project links, settings, aggregate model usage, backups and copies held by external services have separate lifetimes.

Both deletion paths check local recording and job activity, including automation and plugin work. When sharing a recordings volume, configure [Meeting Analyzer activity checks](shared-storage.md#deleting-shared-recordings) and reserve a maintenance window.
