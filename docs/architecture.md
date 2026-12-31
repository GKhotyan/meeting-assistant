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
    Worker --> Zoom[Zoom browser integration]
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

Core owns business operations and persistence semantics. It imports provider interfaces, SDK event/hook data contracts and the pure credential-redaction utility. It does not import concrete STT/LLM/meeting providers, Plugin Manager, built-in plugins, HTTP routes, or CredentialStore. Core recording owns the disk-space budget, media publication and storage accounting. The worker checks the budget at capture start and during capture. Providers can use shared security utilities and domain error types; they cannot import orchestration services. SDK contracts have no dependencies outside the SDK. Each built-in plugin imports only its own directory and the SDK. The explicit registry in `src/plugins/index.ts` is the only cross-plugin assembly point.

`tests/architecture.test.ts` checks module boundaries and cycles across TypeScript and browser JavaScript sources, including type imports and literal relative `require` calls. It checks public browser imports against the HTTP allowlist and compares built-in manifests with the server registry, browser builds, loaders and HTTP assets. No runtime package installation, arbitrary imports, eval, service discovery or DI framework is involved.

## Meeting lifecycle

Controller validates Zoom input, creates a named UUID recording directory and persists `session.json`. It launches the same IPC worker through `dist/src/worker/main.js`. The worker joins Zoom and records through Chromium, PulseAudio and FFmpeg. The browser capture bundle remains `dist/capture.js`, built from root `browser-entry.ts`. Admission and authentication can retry before capture. Once the worker confirms capture, late admission or reconnect notifications can update connection history without moving the capture phase back to joining, waiting or retrying. Stop takes precedence over progress. A terminal result is recorded once, and the active slot remains occupied until the worker exits or closes.

`meeting.created` follows initial persistence; `meeting.started` follows the first persisted recording state; `meeting.completed` follows a successful worker completion snapshot. Failed and interrupted meetings are not reported as completed. On restart unfinished sessions become interrupted rather than rejoining automatically. Scheduler retains persisted launch claims, missed-run handling and DST behavior.

The Zoom provider owns authentication and recovery in `src/providers/meeting/zoom/` and the join, admission, leave and removal flows in `join/`. The worker installs the provider's state and recording hooks. Both the login browser and the worker use `src/infrastructure/browser/` to launch Chromium with caller-owned temporary profiles. The worker adds Zoom join flags for meeting launches.

The capture entry point exports `MediaRecorderChunker` from `src/worker/capture/record-chunker.ts`. Only browser code belongs in this directory. The worker injects the bundle into the meeting page and receives audio chunks through the Playwright callback. File handling and FFmpeg remain in the Node.js process.

## Recording process environment

The HTTP server builds an explicit environment for each meeting worker. The worker receives system paths, temporary-directory and locale settings, the display and desktop paths, PulseAudio client settings, and the recording options `BOT_UI_LOCALE`, `PLAYWRIGHT_BROWSERS_PATH` and `FFMPEG`. The latter two locate executables. Only the worker uses these environment variables. The worker is launched without the server's Node CLI flags, including any `--env-file`, and suppresses Node's implicit forwarding of `NODE_V8_COVERAGE`. [Worker environment and launch](../src/infrastructure/recording-environment.ts).

Chromium receives the system, desktop, display and PulseAudio settings. Linux Zoom sign-in starts a separate Xvfb with system settings only and passes its display number to Chromium. FFmpeg receives system settings, plus display access when capturing the screen. `XAUTHORITY` and `PULSE_COOKIE`, when configured, name local authentication files. Chromium and FFmpeg screen capture can receive the X11 authority path. The isolated Linux login display drops that path and uses its own Xvfb configuration. Only Chromium receives the PulseAudio cookie path from the worker. No authority or cookie values are copied into new environment variables.

`APP_PASSWORD`, AI and transcription provider settings and credentials, webhook credentials, proxy environment variables, and server-only settings such as `NODE_EXTRA_CA_CERTS` and `SCREEN_OCR_PYTHON` are outside the recording allowlists. Zoom account recovery still uses the stored account and existing IPC. The display, window manager and PulseAudio started by the container entrypoint are sibling services of the meeting worker. The environment boundary does not change the container identity, Chromium sandbox settings or access to the shared filesystem.

## Graceful shutdown

The first SIGTERM or SIGINT starts [one shutdown sequence](../src/server/shutdown.ts). Repeated signals leave the original deadlines in place. The server stops listening and checks admission again after startup and request body reads. A request still on an open connection can receive HTTP 503. Core rejects new recordings, transcriptions, summaries and project answers. Scheduling, automatic media cleanup, automation and plugin dispatch stop admitting work. A meeting finalized during shutdown cannot trigger a new workflow.

All limits below are measured from the first signal handler invocation. The process exits as soon as the worker, scheduler, services and HTTP server have finished.

| Elapsed time | Action |
| --- | --- |
| Immediately | Send the recording worker its normal IPC stop request. Wait for process exit or close even after a successful `done` message. Close the Zoom settings browser and drain existing jobs in parallel. |
| 45 seconds | Cancel outstanding work through AbortSignal, deactivate plugins and close remaining HTTP connections. Individual request and plugin deadlines may expire sooner. |
| 50 seconds | Stop waiting for service cleanup, including transports and the Zoom settings browser. Report failure if cleanup did not finish. Continue waiting for the worker. |
| 55 seconds | The worker watchdog sends SIGKILL if needed. An earlier stop or terminal message may already have armed it. Sending a signal does not release the recording slot. |
| 58 seconds | Exit with code 1 if shutdown still has not finished. Compose allows 60 seconds. A failed shutdown task also produces code 1. |

[WorkLifecycle](../src/core/work-lifecycle.ts) separates the signal to stop starting work from the signal to cancel an active request. A valid final response can still replace the previous result atomically. An intermediate summary response cannot initiate another extraction or merge. Image analysis can checkpoint a response but cannot retry a timeout or request the next image. Queued workflows and remaining steps stop. Interrupted jobs and webhook deliveries never replay on restart.

Transcription, summary and image analysis attempts retain their previous saved result and its original inputs. When cancellation prevents completion, an interrupted attempt or the existing in-progress marker records the uncertainty. Readers recognize abandoned markers on restart. Jira previews read the saved summary. The Jira API also reads legacy draft files and recognizes interrupted legacy attempts without replaying them. Project Overview saves only validated answers to history. An interrupted question has no history entry. Check the provider before manually retrying. A cancelled request can still incur charges. A webhook without a definitive response keeps its `unconfirmed` marker and requires explicit confirmation to send again. A timeout, disconnect or crash can leave an external effect or charge even when the app cannot confirm it. Local attempt markers and duplicate-send guards provide no end-to-end exactly-once guarantee.

These are cooperative process limits. Node handles signals and timers between JavaScript tasks. Synchronous validation and atomic file replacement can delay them. Forced termination, a blocked filesystem or a storage fault can prevent the final write or leave partial media. The next startup does not rejoin an interrupted meeting. [Signal tests](../tests/shutdown.test.ts) exercise real child processes with shorter deadlines, temporary files and mock transports.

## Batch transcription

Core validates a completed meeting, finalized audio, options and the single-job limit. It resolves the STT provider snapshot at job start, including the global language and diarization preferences. Manual submissions bind that configuration to the selected audio and destination. Core opens the safe file and owns the stream and its cleanup. Deepgram implements streaming *upload of a completed file*, not live transcription. It owns request URL, Token authentication, Nova-3, diarization parameters, bounded response parsing and normalized segments.

The provider returns provider/model IDs, text, language, timed segments, optional anonymous speaker numbers and creation time. Core atomically saves the result before `transcript.completed`. Failure retains the prior successful result; interrupted requests require manual retry. Limits remain 2 GB audio, 11 minutes per request and 64 MiB response. Cancellation is a provider-call contract; there is no new cancellation HTTP endpoint.

A transcript with no `provider` is interpreted as Deepgram without rewriting its file. `model` is a string. Legacy and explicit Deepgram fingerprints are byte-for-byte compatible; other provider IDs participate in the hash.

## Summary pipeline

The scheduler and **From Schedule** copy explicit `summaryModel` and `issueInsightsModel` selections from `schedules.json` to `session.json` at launch. Missing or null schedule selections inherit current AI settings and leave the corresponding recording field absent. [Model resolution](../src/core/llm-selection.ts) gives a reviewed one-run choice priority over the recording snapshot, then uses the global default. Historical recordings never acquire later schedule overrides. Manual Summary still reads the current linked prompt, falling back to the recording or default instructions. Automation captures its own instructions and effective model at launch.

Each custom choice stores a provider ID and optional model and effort. Compatible profiles use their ID and a nonsecret `profileVersion` derived from the endpoint, connection revision and model. Existing profile-only rules acquire this guard in new recordings at launch. A changed address or model requires a fresh selection. The application keeps credentials in the existing encrypted store. Recording does not require an available LLM.

`GET /api/schedules/ai-options` returns provider choices and safe destinations. Both schedule fields use the same capability validation. `GET /api/sessions/:id/summary` prepares the default form. `POST /api/sessions/:id/summary/preview` prepares a one-run override from a model selection. Send the same object as `selection` alongside `formVersion` in the generation POST. Manual forms bind the active context sources and ordered hook output to the same HMAC as the transcript, instructions, prior result and destination. Before admission, the server checks source stability across asynchronous reads and resolves the current instructions and destination. A stale selection returns HTTP 409. Core saves the processing marker only after validation and passes the checked context snapshot to generation. Scheduled jobs collect hook output independently and retain the context supplied by their workflow steps.

Core retains conservative UTF-8 byte budgeting, output/reasoning reserves, the 64-request ceiling, source splitting, sequential note extraction and recursive merging. Model-specific parameters and response parsing live in the LLM provider layer. Unknown models retain the conservative context/output fallback. Reasoning text, refusals, malformed responses and output exhaustion never replace a successful summary. `summary.generated` follows durable result persistence, and its handler can immediately read that result.

Additional context is JSON-encoded in a user message labelled untrusted source data. Core splits the transcript and groups notes using the base prompt and model budget. Screen timelines and Jira details are admitted in the final request. When an admitted source requests audio-relative transcript timings, Core adds timed excerpts if space remains. The combined supplementary input is limited to 16 KiB, including metadata. Time overlap helps identify topics, while the conversation determines which issues were discussed and what was decided. Accepted fragments and source links are saved as provenance. Omitted material produces a saved `contextWarnings` notice. Plugins do not initiate retries or paid generation.

The composition root supplies Jira's summary output extension. Core budgets its instructions alongside the admitted context in the final request and separates its structured output from the summary text. Jira validates issue keys and quotes against the admitted issue data and summary before Core publishes the combined result atomically. The Jira tab compares the saved issue versions with the current cache.

### Optional Jira candidates

Jira Integration owns the [optional schedule filter](plugin-development.md#additional-jira-issues), search, meeting snapshot and manual selection. The composition root supplies the existing Jira project reader independently of Analytics, a scoped publication guard and live recording notifications. The recorder never awaits Jira. Atomic publication checks the credential and link revisions, meeting membership, active operation and recording reserve. The meeting data key registry covers both storage accounting and full deletion while plugins are disabled.

New recording-start attempts can retain the validated launch filter in the meeting's Jira record. It can seed an explicit current lookup when the original scope is still valid. Older records remain readable without a saved filter. The tab reads saved lists locally and keeps the original list available after a manual lookup.

The Summary hook and Issue Insights host independently read the selected snapshot locally. Summary provenance for this source points to the saved version. Neither consumer treats candidates as evidence.

For a linked meeting, a Jira fetch from transcript keys or AI Screen Analysis requests the project in the same issue call. An exact canonical key and matching Jira project ID allow the plugin to retain the stable issue ID in a sealed snapshot. The seal binds the meeting, source, account, project link, ordered selection and returned data. Issue Insights checks the seal and rejects denied IDs and conflicting mappings. A signed card or selected delivery candidate allows extraction, publication and viewing for this meeting even if Jira Analytics has never run. Reading history and editing still require Analytics permission. Old snapshots without identity evidence use the existing Analytics mapping until the issue source is fetched again. Refreshing a source reads current Jira data. The meeting tab can submit several reviewed sources together. The Jira plugin shares matching reads within that request while caching results independently for each source.

## Schedule automation

Automation is off by default. A scheduled launch or a manual launch from **From Schedule** resolves the ordered steps, scenario choices, provider and model identifiers, processing options and summary instructions. A manual launch submits the selected schedule ID and revision with its Zoom link. The server verifies all three before starting the recording. Each schedule has a revision UUID, including older rules assigned one on load. The first recording transition saves the plan in private `automation.json` beside the recording. A cancelled join creates no workflow. A plan write failure leaves the recording usable and records that automation could not start in the meeting manifest.

The controller saves the completed manifest durably before authorizing that plan once. Only the live process has the start callback. The best-effort `meeting.completed` event remains available to plugins. Lost or duplicate notifications cannot start a second job. A restart leaves a plan with no attempt as **Not started** and an unfinished run as **Interrupted**. These states are derived on read. No recovery writes or paid retries are required. Older runs retain their recorded steps. A missing history file never pulls steps from today's schedule.

The workflow serializes meetings in completion order and records a durable running marker before each step. Waiting for a processing slot leaves the step planned. Each marker includes prior completed steps. The terminal write records completion or the first failure and marks remaining steps as not started. The job services report the outcome of that exact attempt even if another job later replaces the result. A running marker proves an attempt began, without confirming delivery, billing or success. Check saved artifacts and remote delivery records before retrying manually.

The history includes instruction fingerprints, never a copy of the full prompt or connection credentials. A process-local HMAC identifies the relevant connection, including credential changes, for pending work in that process. These identifiers cannot be compared across service restarts. The host checks Deepgram, summary, image analysis, Jira and webhook connections before each operation and stops on a changed or unavailable connection. Deepgram language and diarization are resolved from global settings when its transcription step starts. A changed global summary selection cannot redirect an existing plan. Removing a compatible model returns HTTP 409 with dependent schedules, including disabled rules and image analysis dependencies.

The Jira step uses the saved Screen OCR timeline to fetch keys, titles, statuses and descriptions. Screen OCR contributes capture intervals and audio offsets when available. The final summary request receives this attributed context within the model budget.

## Plugin lifecycle and delivery

All code ships with the application. Missing `settings/plugins.json` means every plugin is disabled, regardless of manifest defaults. Enabled state persists independently of activation success; activation/configuration errors are sanitized and displayed without stopping core operations. Disabling keeps settings and generated data. Duplicate IDs, unsupported API versions, unsafe routes and unsupported dependency declarations fail registration.

Events and hooks run in plugin-ID order. Each call has a cooperative deadline (3 seconds by default) and error isolation. Timed-out promises have their results ignored; JavaScript execution is not sandboxed or preempted. Plugins must honor AbortSignal and clean up resources. A disabled plugin receives no new events/routes/hooks. Results from a hook or endpoint whose activation changed while awaiting are discarded.

Delivery is best effort, local and non-durable: no replay, exactly-once or crash delivery guarantee. An already running handler can overlap disable; cancellation is cooperative. Future integrations requiring durable delivery need their own idempotent outbox design rather than stronger claims about this bus.

## UI and HTTP

One HTTP server applies existing Basic Auth, CSP, Origin, Content-Type and body limits before all plugin routes. Catalog and toggle routes live under `/api/plugins`; functional routes must be explicitly registered. Meeting routes require a validated accessible `meetingId`. Settings routes are separately scoped and reuse the app’s write request checks. Disabled functional endpoints return 409. Provider metadata is separate at `/api/providers`, and settings remain independent of plugins.

The base `public/core/plugins.js` host renders catalog metadata and active meeting tabs. It uses fixed local ES-module loaders. No plugin bundle loads on an ordinary base page; opening an active Statistics tab loads its bundle. Disable removes its tab/panel and returns an open plugin page to Recording. Import/mount races are invalidated; unmount aborts pending work and invokes cleanup. The host also supports controls within active plugin settings cards. Server-evaluated tab availability can depend on saved meeting data.

## Data and security

The deployment serves one trusted operator. Every client with application access shares control of recordings, settings and external operations. Keep publication on loopback where possible. For remote use require server mode, Basic Auth and HTTPS through a trusted proxy or an SSH tunnel. Restrict network access and set `PUBLIC_ORIGIN` to the exact browser origin when a reverse proxy changes it. [Server access configuration](deployment.md#run-on-a-server).

Use a dedicated host or VM for production. The supplied image runs as root inside the container. Chromium runs with its sandbox disabled. The recording worker has its own process and a filtered environment. The server, worker and capture processes run under the same UID and can access shared mounts. Those measures provide limited isolation between the processes. Mount the dedicated data and recordings roots at `/data` and `/data/recordings`. Keep unrelated host directories and the Docker socket outside the container.

The existing bind mounts, UUID-only folders, named folders, media sidecars and JSON formats are retained. New files are `settings/plugins.json` (version 1, activation and nonsecret settings) and `plugins/<id>/<key>.json`. Scoped storage validates each segment, rejects descendant symlinks, bounds JSON size, uses private file modes and random temporary files with atomic rename. It assumes one writer and a trusted administrator-owned data root; it is not a filesystem sandbox against a hostile local administrator or concurrent directory replacement.

AES-256-GCM credentials stay in `settings/api-keys.json` with `secrets/master.key`. Stop all writers before backing up both roots. Include the recording files, sidecars and plugin state, preserve permissions and back up the credential document and its matching key together. Protect both roots and the backup as sensitive data. [Backup and restore procedure](shared-storage.md#moving-or-restoring-a-deployment).

The Plugin SDK restricts which app services reviewed code receives through its context. It provides detached snapshots and scoped storage and runs in the server process without a sandbox. The two plugin-specific connection adapters expose their own credentials to the built-in Jira and Outgoing Webhooks backends. LLM adapters keep provider credentials in the host. [Built-in plugin permissions](plugin-development.md#built-in-plugin-permissions).

[Issue Insights](plugin-development.md#issue-insights) uses a separate SQLite worker. Its host prepares the transcript in a confirmed Jira scope and can add saved AI Screen Analysis evidence and permitted source-specific Jira context. Its read-only [context extraction](plugin-development.md#local-context-extraction) preserves individual mentions and conflicting screen evidence without writing observations. The **Extract Issue Insights** meeting tab previews local sources and selects a provider independently of Summary. Its [manual analysis](plugin-development.md#manual-observation-extraction) can send the full transcript and selected context in one provider request. The host starts a durable attempt before dispatch and revalidates the inputs before publication. The [saved meeting view](plugin-development.md#viewing-saved-observations) filters observations and counts on the SQLite worker using the same meeting-specific issue identities. A matching local Analytics selection can supplement those identities. Known restrictions still apply when Analytics is disabled. The [Analytics drawer](user-guide.md#jira-analytics) reads meeting history through an optional host adapter. The Analytics worker verifies the selected point for each page. The host checks project access separately from any single meeting permission and returns only dates, types and saved observation text. Issue Insights never uses classic Screen OCR, including through Jira aggregates. Only explicit activation can initialize `plugins/issue-insights/insights.sqlite` and its matching installation marker in `settings/issue-insights.json`. Back up and restore both together with the archive. The database contains sensitive text. Keep its private permissions and any SQLite sidecars intact. The host counts the database once under plugin results and reports its sidecars as temporary space. Media cleanup leaves both the database and journals alone.

Settings → Storage removes finalized recording media listed in the meeting manifest and finalized recorder screenshots left by an interrupted worker. Manual previews expire after ten minutes and include file identities so a replacement is skipped. Automatic cleanup is off by default and stores its daily schedule and last result in `settings/storage-cleanup.json`. Both modes use the recording end time for retention. Meetings, transcripts, summaries, OCR reports and recovery chunks are kept. Default transcript protection keeps audio until a matching usable transcript exists. Manual recovery cleanup requires an idle completed meeting, valid finalization evidence and a successful full decode. It keeps ineligible chunks and protects the verified final audio from subsequent media cleanup. See [recording storage and recovery](recording-storage.md) for private modes, disk checks and recovery behavior.

**Delete recording** removes the entire meeting folder, including archived sidecar files. It also removes that meeting's Screen OCR report, AI Screen Analysis report and frame checkpoints, Jira issue snapshots and Jira update drafts. The host derives exact storage keys from the meeting ID and all supported Jira source IDs. This works with existing files and disabled plugins. No plugin activation, credentials or readable report is required. New meeting data formats must register their keys in `meetingDataKeys` in `src/plugins/index.ts`, including any legacy keys.

The host checks activity, the recording identity and the selected paths. When an Issue Insights database exists, it first deletes the meeting across all scopes in one SQLite transaction, even when the plugin is disabled. A failed database cleanup returns HTTP 503 and keeps the recording folder. The host checks activity and recording identity again before removing individual plugin files and then the recording folder. Missing JSON keys are harmless. SQLite and the filesystem have separate commit points. A failure can leave partial results. After fixing storage, retry deletion while the meeting is still listed. Check the disk manually if a partial folder removal left no readable session.

Project answers can contain information from multiple meetings. They stay in project history until deleted separately. Webhook delivery records have no automatic expiry. Unconfirmed delivery markers survive meeting deletion to preserve duplicate-send protection if a recording is restored. Project links, settings, aggregate model usage, backups and copies held by external services have separate lifetimes.

Deletion checks active recording through worker exit, transcription, summary generation, automation, and tracked plugin jobs such as Screen OCR, AI Screen Analysis, Jira and webhooks. Cleanup preview and automatic cleanup skip busy meetings. Manual confirmation checks every selected meeting before removing any files. Deletion and cleanup revalidate the indexed directory and session manifest before removing data. Media cleanup also checks file identity against the selected files. Manual recovery cleanup verifies the final audio before removing redundant chunks and records durable protection for that audio. [Recording storage and recovery](recording-storage.md).

## Storage ownership and degraded startup

Run one writer on a supported local filesystem within one host and Docker engine. The production entry point acquires exclusive advisory locks on both directory roots before constructing services. It reads recording settings and schedules into validated snapshots once, before the Controller can recover sessions, reconcile cleanup journals or attach legacy schedule references. The worker launcher duplicates the descriptors after its IPC channel. Both FFmpeg writers receive copies. The server keeps its own copies until process exit, including the full shutdown drain. [Ownership contract and deployment limits](shared-storage.md#exclusive-ownership).

A failed configuration check switches the Controller to read-only indexing. Its recovery guard suppresses persistence for interrupted transcription and summary reads, including card projections. Automation status is computed in memory. The scheduler is absent, plugin activation is skipped and the storage timer stays off. The HTTP server applies authentication and request checks before allowing archive GET routes, static assets and empty schedule and plugin lists. Summary reads skip provider resolution. No credentials are required to read historical files beyond the configured HTTP authentication.
