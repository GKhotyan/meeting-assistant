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

Export `manifest` from the plugin's `manifest.ts` and use the plugin ID as its directory name. For plugins with UI contributions, bundle `frontend/index.js` as `public/plugins/<id>.js` and use `/plugins/<id>.js` in the loader and HTTP allowlist. The architecture tests compare these entries with the server registry and manifests.

A manifest declares `id`, `name`, `version`, `description`, `enabledByDefault`, `pluginApiVersion`, `capabilities`, and `uiContributions`. IDs use lowercase words separated by hyphens, beginning with a letter, at most 80 characters. IDs must be unique, stable and safe for paths/URLs. No credentials belong in metadata. Dependencies can be declared in the contract, but nonempty dependencies are currently rejected rather than implicitly resolved. Corrupt or unreadable state disables all plugins with a catalog recovery error while Core remains available; toggles cannot overwrite the damaged file. Missing plugin state always means disabled; the built-in reference explicitly declares disabled by default.

## Lifecycle and context

Optional `activate`, `deactivate`, and `validateConfiguration` receive PluginContext and AbortSignal. Implement idempotent activation/deactivation, honor cancellation and release listeners/timers. Manager exposes activation status in its catalog; activation failures are sanitized, remain visible and do not stop core operations. A failed enabled plugin can be disabled and re-enabled to retry after configuration is fixed.

Context provides safe meeting metadata (ID, name, status and creation timestamp), completed transcript snapshots, completed summary snapshots, scoped nonsecret settings, scoped JSON storage and logging. Snapshot objects are detached/frozen and do not offer mutation operations. Ready-data getters return undefined when no successful result exists. Retained successful results remain readable during a replacement or after its failure. Meeting getters reveal no Zoom URLs or account details. Scoped writes stay under `data/plugins/<id>/`; keys are single safe path segments. Do not put credentials in this storage or settings.

The logger accepts only typed lifecycle and operation event names, and records the plugin ID. The SDK is a code-level contract for reviewed plugins. Plugins run in the server process without a runtime sandbox.

### Built-in plugin permissions

All built-ins receive the common context described above. The matrix lists additional host adapters and the operations exposed by each implementation. Manifest capabilities describe intended access. The host checks `screenshots:read` for screenshots and checks both the built-in ID and capability for the LLM adapters. The two connection adapters are selected by built-in ID.

| Plugin | Additional host access | HTTP and UI operations | Summary hook and schedule step |
| --- | --- | --- | --- |
| Transcript Statistics | Common context | Meeting GET and Statistics tab | None |
| Screen OCR | Ready screenshot streams and timestamp sidecars | Meeting GET/POST and OCR tab. Local OCR subprocess | Saved intervals and `analyze` |
| AI Screen Analysis | Ready screenshot streams and timestamp sidecars, host image-model adapter | Meeting GET/POST, model and request-policy settings, analysis tab | Saved intervals and `analyze` |
| Jira Cloud | Own connection and token, project reader, saved issue keys and summary, guarded meeting storage | Project links, status and JQL selection, meeting lookups, update previews, manual writes to Meeting Assistant Comment | Optional recording-start snapshot, saved issue context and `issues` |
| Jira Analytics | Read-only project reader and scoped analytics snapshot port | Project verification, manual refresh, local points and issue history, Analytics tab, local issue permissions for the host | None |
| Issue Insights | Scoped host extraction adapter | Completed meeting tab, status, observations, preview and start | Selected LLM endpoint on explicit extraction |
| Outgoing Webhooks | Own destination, token and mapping, full saved summary artifact for formatting and delivery identity | Connection settings, meeting status and send/retry requests, Webhook tab | No summary hook. Schedule step `send` |

Jira's `context.jira.connection.get()` returns its own site URL, account email and API token to the built-in backend. Jira can read issues and project statuses at that site with the configured account and read prepared update text from the saved summary. Outgoing Webhooks' `context.outgoingWebhooks.connection.get()` returns its own URL, X-API-Key token and mapping to the built-in backend for delivery. Both adapters read and save their own record in the encrypted credentials document. HTTP responses expose safe settings metadata and keep stored tokens out of browser responses. These adapters expose neither the credential store nor another plugin's credentials. The image model adapter resolves provider credentials inside the host.

### Shutdown

Check the optional `context.stopping` signal before launching a background job after an await and before any follow-up request or retry. Once it fires, finish and save an in-flight result if possible. Respect the separate operation signal for cancellation. A route that returns before its job completes must register that work with the host activity callback, release it in `finally` after saving, and cancel and await it on deactivation. Keep the last successful snapshot and persist a marker before an external action with an uncertain outcome. See [graceful shutdown](architecture.md#graceful-shutdown).

## Events

Implement `onEvent(event, context, signal)` for `meeting.created`, `meeting.started`, `meeting.completed`, `transcript.completed`, or `summary.generated`. Events contain only type, meeting ID and occurrence time; fetch safe completed data through context. Notifications follow successful persistence. Delivery is in-process, best effort and non-durable. There is no replay, exactly-once guarantee or automatic retry. Handlers should be idempotent when integrating with external systems. Disabled plugins receive no new calls; an already running call must observe its abort signal cooperatively.

## Summary context hook

Manual Summary previews and submissions can invoke this hook multiple times before a job starts. Read saved data only. Keep the output deterministic and avoid network calls, paid operations and writes. The host withholds image analysis, summary text analysis and webhook adapters during collection.

`beforeSummaryGeneration(meetingId, context, signal)` returns fragments with `source` and `content`, and optional `links` and `kind` for provenance. Use `finalOnly: true` for context that belongs in the final request. An accepted fragment with `includeTranscriptTiming: true` can add audio-relative excerpts to that request within its remaining budget. Manager supplies the actual plugin ID and runs hooks in sorted plugin-ID order with a cooperative 3-second deadline per plugin. Errors and timeouts are isolated. A result from an activation that was disabled or replaced while awaiting is ignored.

Manager returns a `SummaryContext` envelope with attributed fragments and explicit omission/failure warnings. It filters individual source/content size and bounds aggregate context. Core independently checks the serialized size (16 KiB including metadata), uses only spare room after reserving full transcript parts, and records omitted-context warnings. Accepted fragments are JSON-encoded untrusted user-message data, not system instructions. Accepted source content and links are saved in summary provenance. Never use this hook to mutate prompts, meetings or global state. Optional extension failures do not retry generation or cause extra paid requests. The reference Statistics plugin has no hook and adds no artificial content to real summaries; test plugins cover this mechanism.

## Schedule automation steps

Declare an optional `automationSteps` array on the `Plugin` object. Each step has a stable local ID, a title, an optional list of named choices, and an asynchronous `run(context, meetingId, choice, signal)` handler. Return after the operation finishes and any result is saved. Honor the signal when doing I/O. Return an empty array when there is no summary context, or return bounded source fragments that the host attributes to the plugin. Use `PluginRouteConflict` for a failure with a safe user-facing message.

The host advertises steps only while their plugin is active. Schedules persist explicit selections as `plugin-id:step-id` and an optional choice ID. Activating a plugin exposes its steps in **Add step**. Only a user saving the schedule adds a step to a chain. A saved step stays in place when its plugin or choice becomes unavailable. An execution that reaches that step stops there. Use stable IDs across releases and test availability, explicit selection and cancellation when adding contributions.

## Routes and UI

A backend route declares a fixed lowercase path and a handler. Meeting routes use `/api/plugins/<id>/<path>?meetingId=<id>` and accept GET or explicit POST. Settings routes explicitly declare `scope: "settings"` and use the same path without a meeting ID. They can also declare PUT and validate the supplied JSON object before saving. POST requires an empty JSON object by default. A meeting POST can opt into a JSON object with `acceptsInput: true`. Its handler receives the object as its fourth argument and validates its fields. Mutating methods share the host Origin, content type and body-size checks. The manager checks activation, the registered method and access to the meeting for meeting routes. Disabled functional endpoints return 409. Unknown plugins, endpoints or meetings return 404. Route handlers receive a signal that aborts on timeout or plugin deactivation. Routes can declare a deadline up to 30 seconds. Longer jobs should start asynchronously and cancel through plugin deactivation.

Plugins that declare `screenshots:read` receive a screenshot reader in their context. The reader lists only ready screenshot entries for the specified meeting. Each entry opens an owned stream through the recording file guard and can read its bounded timestamp sidecar. The context exposes no recording directory paths.

The host provides `imageAnalysis` to AI Screen Analysis through its `llm:analyze-image` capability. The adapter exposes configured model labels, prepares the selected model and makes one attempt when called. Its cancellation signal bounds the operation, and its request callback runs immediately before the provider transport. The host resolves connections and credentials and records provider-reported usage in **Settings → LLM Statistic**.

Enable **AI Screen Analysis** under **Settings → Plugins** and choose a **Provider** and **Model**. The plugin uses credentials from **Settings → AI models** and stores its selections separately from summary settings. Then open the plugin tab on a finished recording with ready screenshots and choose **Extract Jira issue keys**. The scenario sends the upper 30% of each screenshot, cropped at its original width with FFmpeg. Byte-identical crops share a result. Each screenshot retains its original timestamp and evidence link. With a compatible endpoint, image support depends on the selected server and model.

### Request preview, limits and outcomes

The default **Automatic** request budget covers every selected screenshot and its allowed retries. Choose **Fixed limit** to set a cap of 1–1,000 attempts. The default policy waits 60 seconds before retrying a screenshot after invalid Jira data, a lost response, a timeout, or HTTP 429, 500, 502 or 503. Timeout responses include HTTP 408 and 504. Each image gets up to two retries within the operation's request budget. A valid reply lets the operation proceed to the next screenshot. Authentication and configuration errors stop the operation. Settings apply to manual and scheduled analysis and are captured when the operation starts. Explicitly saved limits and retry preferences still apply. Cancellation and shutdown interrupt the wait.

The meeting tab shows the maximum request count for the selected frames, including retries and any fixed limit. Deduplication and checkpoints can reduce the actual total. The tab displays the destination and model. A change to credentials, destination, model, policy or selected frames before starting requires a fresh preview and another explicit action. Each admitted operation uses its captured connection for every request. An attempt is counted at the transport call, including retries. In-memory cache hits and checkpoint hits make no new calls. The report shows selected frames, distinct crops encountered, both reuse counts, attempts, retries, successful requests, failed requests and requests with unknown outcomes. For an unfinished operation, the distinct count covers only images encountered so far.

A request is successful when it produces a valid scenario result, including a result with no issue key. A definite failure includes a rejected request or a complete response with invalid results. Timeouts, HTTP 408, upstream 5xx responses, lost responses, interrupted requests and attempts left in flight after restart can have an unknown outcome. The provider may have processed them. These counts do not estimate billing or monetary cost.

Before each network call the plugin saves its attempt marker. A crash between saving the marker and sending the request can also leave an unknown outcome. It checkpoints each valid image result and stops before exceeding the limit. The previous complete report stays readable if the new operation fails or is cancelled. Choosing **Continue** explicitly starts a new bounded operation and reuses matching checkpoints from the unfinished one. Counts in the new operation describe its own transport calls and reused results. A fresh run after completion starts with a new checkpoint. The full report is published after all screenshots have been processed. Legacy reports keep their historical unique-image count and do not infer network attempt counts from it.

Choose **Save partial timeline for summary** to save a timeline from an unfinished analysis. It includes the consecutive screenshots that match saved results before the first missing match. Valid responses without a Jira key count toward coverage. Saving uses local screenshot data and makes no provider requests. The partial timeline is shown separately from the last complete screen report. The **Summary** tab lists it as a supplementary source with its screenshot coverage and includes its intervals alongside the transcript when you generate a summary. After screen analysis completes, the next summary uses the complete timeline.

The report groups consecutive captures of the same issue into UTC intervals. An estimated end is the next capture within the normal sampling cadence. After a gap or the last capture, the interval ends at the last observation. Legacy reports use their saved capture times and matching screenshot metadata when available. While the corresponding analysis plugin is enabled, summary generation includes saved AI Screen Analysis and Screen OCR intervals in the final request, subject to the model's context budget. Audio offsets help match screen captures to transcript segments.

To run this scenario automatically after a recording, add **AI Screen Analysis** under **Schedule → Automation** and select **Extract Jira issue keys**. The step uses the plugin's saved vision model. After changing an OpenAI-compatible API base URL, save the vision model again in the plugin settings before running manual or scheduled analysis. Place the step before **Generate summary** to include the resulting screen intervals.

Catalog: `GET /api/plugins`; item: `GET /api/plugins/:id`; toggle: `PUT /api/plugins/:id/enabled` with exactly `{"enabled":true}` or false. Provider configuration remains independent.

A `meeting-tab` contribution has an ID and title. Its URL uses `#meeting/<meeting-id>/plugin-<plugin-id>-<tab-id>`. A tab can require a ready screenshot through `requiresRecordingFile: 'screenshot'` or a local plugin result through `requiresMeetingData: true`. The latter calls the synchronous `meetingTabAvailable` hook. Add `showWhenUnavailable: true` to keep a tab that requires meeting data visible and disabled until the hook passes. Keep this hook local and read-only. Meeting detail polling refreshes the available tab keys without contacting external services. The host waits for meeting metadata before resolving a conditional link.

The host creates/removes tabs and panels, shares keyboard navigation with the core meeting tabs, and lazy-loads the active plugin's fixed browser module. Meeting modules implement `mount({element, meetingId, api, signal})` and may return cleanup. A `settings` contribution adds a form or controls within the enabled plugin's catalog card. Its module implements `mountSettings({element, api, signal})`. Both slots must remove listeners and timers and ignore asynchronous results after abort. Render external text with DOM methods. The host returns an unavailable plugin tab to Recording.

A `project-tab` contribution declares an ID and title in the manifest, with a registered browser asset and loader. It uses `#project/<project-id>/plugin/<plugin-id>/<tab-id>` and lazy-loads `mountProject({element, projectId, tabId, api, signal})` when opened. Return cleanup for resources owned by the tab. `ProjectPluginRoute` declares a fixed path and GET, POST or PUT at `/api/projects/<project-id>/plugins/<plugin-id>/<path>`. GET declares allowed query keys. The router and manager check project scope, activation and the registered method before dispatch. The project ID is supplied by the host.

## Screen OCR maintenance

Classic Screen OCR is in maintenance-only mode. LLM-based AI Screen Analysis is the primary direction for image analysis. Preserve existing OCR scenarios, report formats and historical data compatibility. Apply the [maintenance and verification policy](../AGENTS.md#screen-ocr--maintenance-only) to changes that affect Screen OCR or its shared contracts. Jira Integration can continue to use saved OCR results for its existing workflows. [Issue Insights](#issue-insights) excludes them entirely.

## Transcript Statistics walkthrough

Its backend reads only `context.transcripts.get(meetingId)`. It counts whitespace-separated words, segments and distinct valid nonnegative anonymous speaker IDs, and computes the min/max recognized segment range. It returns language, normalized STT provider and model. Missing speaker/timing/language data is null and displayed as Unavailable; no completed transcript returns `available:false`. Segment range is explicitly not meeting duration. Legacy provider-less Nova-3 data is normalized to Deepgram in the context adapter without modifying disk files.

Its frontend imports only when the active Statistics tab is opened. It calls its gated endpoint and renders read-only metrics. It uses no credentials, models, external requests, extra containers, hooks or scheduled work. Disabling removes the contribution but preserves state and files.

## Jira Cloud

Jira stores its connection under `pluginSecrets.jira` inside the existing encrypted credential document. The composition root supplies saved keys from the public Screen OCR and AI Screen Analysis readers through `context.jira.issueSources()`. Each analysis plugin owns its report format and storage. The settings response exposes the site URL, email and whether the connection is configured. The token is write-only at the HTTP boundary.

Enable **Jira Cloud** under **Settings → Plugins**, save the HTTPS `atlassian.net` site URL, account email and an API token for that site, then choose **Test connection**. The **Jira** tab is available on every meeting while the plugin is enabled. For screenshot lookups, run **Jira issue timeline** in Screen OCR or **Extract Jira issue keys** in AI Screen Analysis. Open **Jira**, choose an available source and select **Fetch issues**. If only one source has keys, Jira selects it automatically. Jira caches the fetched list for each source and shows the selected list when you switch. Descriptions are displayed as bounded plain text. Jira reads require issue permissions for the configured Atlassian account.

For audio-only meetings, save a transcript and select **Fetch Jira issues from transcript**. The plugin recognizes explicit keys such as `MC-4059` locally. Link the meeting’s project to Jira to also recognize `MC 4059`, `task 4059` or `задачку 40 59`. Scheduled meetings use their schedule’s project. The parser reads digits, skips unrelated bare numbers and keeps the first 50 distinct keys. Check the matches because transcription errors can lead to unrelated issues. **Fetch issues** sends the keys to Jira and saves the returned issue details. This lookup sends no transcript text to Jira and uses no language model.

Jira uses the saved partial AI Screen Analysis timeline for the current unfinished analysis when one is available. It can also use the last completed report after its analysis plugin is disabled or a later analysis fails. **Prepare Jira updates** appears once a summary is saved and at least one source has issue keys. While Jira is enabled, summaries use saved Jira details from all current sources. The scheduled Jira step fetches descriptions using the Screen OCR workflow. For manual summaries, use **Fetch issues** on the meeting's Jira tab to save the task details first.

On a project page, open **Jira**, enter a Jira project key and choose **Save project link**. **Load statuses** lists the Jira workflow statuses for each issue type in the linked project. The link stores the Jira site and project ID in the plugin's scoped storage. Switching Jira sites requires a link for the new site. The host checks that the local project exists before dispatching these built-in operations through the plugin activation gate.

### Additional Jira issues

**Fetch additional issues from Jira** is off by default. In a recurring schedule, choose a linked project, enable the option and choose **Select statuses** or **Custom JQL**. **Load statuses** reads workflows across issue types. Saved selections use numeric IDs. **Check query** explicitly runs a one-result search. Choose **Use in Meeting Summary**, **Use in Issue Insights** or both. The schedule stores the query as private configuration in `schedules.json`. Keep secrets out of it.

The Jira backend takes a copy of the scheduled launch selection on meeting creation. It starts one bounded search after the recording transition. It can run independently of post-recording automation, transcription and screen analysis. A failed join produces no search. Interruptions and restarts never replay an operation. Changes to the connection or project link invalidate the selection.

The [Jira Cloud enhanced search endpoint](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/#api-rest-api-3-search-jql-post) receives a POST body with a numeric project restriction around the entire predicate. Sorting stays outside the predicate. The backend checks every issue's project ID and key, limits paging to five pages and 50 issues and limits normalized descriptions to 1,600 UTF-16 units. The issue array fits in 128 KiB. Partial coverage is labelled. Page results reflect the retrieval interval and may include changes made during recording.

Open **Jira → Additional Jira issues** on a completed meeting for a [reviewed manual fetch](manual-operation-api.md#additional-jira-issues). This reads current Jira data, including for old meetings. Each meeting has one recording-start slot and one replaceable manual slot. A successful manual fetch selects the manual result. You can switch back to the original. Each slot retains its own consumer choices.

Selected Summary candidates are untrusted reference data. Only the final summary request can receive them, within the existing context budget. Summary saves their version and retrieval label. The source remains in Jira storage. A matching status or list membership alone provides no evidence of discussion. No extra Jira request occurs during generation.

### Jira update previews

When a saved summary has explicitly keyed **Дополнения к Jira** or **Jira additions** sections, **Prepare Jira updates** copies their text directly. Load the issue destinations with **Fetch issues**. The tab uses the saved text without a model request. The usual destination, field and confirmation checks still apply when sending.

Before generating the summary, use **Fetch issues** to include Jira task context. The same summary request can produce **Jira additions** in its regular Markdown. **Prepare Jira updates**, immediately after **Summary**, copies the saved blocks for the chosen Jira source. Drafts stored by older versions remain readable.

In **Schedule → Automation**, place **Fetch Jira issues from screenshots** before **Generate summary** to include the fetched issue details. Review the drafts in the meeting tab. The disabled **Prepare Jira updates** schedule option lists potential Jira publishing destinations.

On **Prepare Jira updates**, review the issue URL, field and text next to the draft, then select **Send to Jira** to send it immediately. Sending writes the reviewed draft as plain text to **Meeting Assistant Comment** (`customfield_17589`), a Jira **Plain paragraph** field. The configured Jira account must have permission to edit the issue, and the field must be associated with the project and issue type. The server verifies the field name, schema and empty value on the issue immediately before writing. Jira enforces edit permissions when it receives the update. The supporting quote stays in the preview for review.

## Jira Analytics

Jira Analytics is registered separately from Jira Cloud, starts disabled, and contributes the project **Analytics** tab. Its math, catalog, sync coordinator, saved preferences and UI live in the plugin. The host supplies the restricted `JiraProjectReader` capability with fixed project, catalog, search, issue-access and history reads. The reader adapts the saved Jira connection and project link and pins the destination and current credential version for each explicit operation. The plugin receives safe project data through the port. It has no generic Jira transport or access to the token.

The host controls filesystem paths, size limits, the worker and the final pre-publication guard. The plugin owns schema validation, access rules, coverage and point calculation. The worker reads and validates the single revisioned snapshot and writes its atomic replacement off the main event loop. Paged points and issue details are tied to the current snapshot and criteria revisions. The 64 MiB allowance is specific to analytics snapshots. Ordinary scoped records retain their 1 MiB limit. Binding, preferences and durable access state use separate records.

The backend creates its coordinator on activation. Deactivation aborts active work and closes the worker. Shutdown uses the same cleanup through the manager. Browser unmount cancels local requests and clears its view and card cache. An accepted refresh belongs to the backend and can finish after the tab is closed. See the [manual operations contract](manual-operation-api.md#jira-analytics).

## Issue Insights

Issue Insights starts disabled. Its factory receives lifecycle and manual extraction operations from the composition root. The host owns the internal structured observation API, worker, paths, access checks and deletion. The server can extract candidate context locally. The meeting tab shows the destination before the user sends speech and selected context to an LLM. There is no automated observation generation or issue view. First activation requires a compatible runtime with `node:sqlite` and backup support (Node 22.16+, 23.8+ or 24 and later within their respective release lines).

For a linked project, enable Jira Integration and use **Fetch issues** on the meeting’s **Jira** tab. A signed card or selected additional issue can confirm the stable ID for that meeting. The host checks membership, meeting creation time, account, project link and saved sources locally. Jira Analytics is optional.

On activation Jira Analytics registers a server-only reader for the current project binding, revisions and permitted issue ID/key pairs. It uses the validated local snapshot independently of chart filters. Disabling Analytics invalidates access that uses this reader. The stricter project access remains mandatory for full packets, corrections and cross-meeting queries. An unconfirmed mention in a confirmed project scope may be retained without a verified issue ID. Only verified links can appear in issue history. The host resolves current meeting membership and checks input versions for the selected page.

The internal `prepare` operation reads local data only. The saved transcript is sufficient in a confirmed Jira scope. The following rules apply to additional inputs.

- AI Screen Analysis is optional and is the only visual source. While active, it supplies the saved partial timeline matching the current checkpoint or the last completed report. The host checks a display against the detected issue key, frame number and report version. A display alone cannot establish discussion.
- While Jira Integration is active, the host reads individual meeting snapshots for the transcript and any available AI Screen Analysis keys. It checks the site, account, ordered key list, canonical issue URL, saved identity evidence and known restrictions. Jira details provide context only. Each mention or display must have independent evidence in the transcript or AI report.
- A selected additional snapshot can supply unmentioned candidates. The host checks both project identities, site, connection, link revision, credential version and source selection. Explicit denials and ID/key conflicts take precedence. Candidate IDs outside the Analytics snapshot never grant SQL history or correction access.
- Never read combined Jira results, meeting summaries or data of unknown origin as evidence. Classic Screen OCR has no role in preparation, fallback, versioning or invalidation, including through saved Jira data.

The source version keeps the existing audio hash and appends a separate hash only when saved context contributes. Media cleanup can preserve previously verified speech times without hiding changes to the report or Jira context. The host rechecks inputs before publication. Disabling AI Screen Analysis drops its frames and associated Jira context from new inputs. Earlier results retain their original versions.

### Local context extraction

Use `services.issueInsights.extractContext({ access, mid, signal })` with current meeting or project access. The [host](../src/server/issue-insights-host.ts) reads the same detached inputs as `prepare` and passes a stateless matcher to the [context builder](../src/plugins/issue-insights/context.ts). This operation has no HTTP route. It returns a transient `MeetingContext` and never starts a processing attempt, publishes an observation, edits a correction or calls a provider.

- `transcriptMentions` yields each occurrence. `transcriptKeys` still limits the existing Jira lookup to the first 50 distinct keys. Number cues and spoken prefixes use the confirmed Jira project key for extraction. The existing Jira snapshot lookup keeps its own linked-project rules.
- Text ranges are zero-based, half-open UTF-16 offsets. Each segment part has its own exact quote and offsets. Missing or ambiguous alignment can leave a mention without timing. Times are audio-relative milliseconds at segment precision. The context retains the full transcript in `text` and every indexed segment once, including anonymous speaker numbers when available. `additional` describes the selected snapshot and each matching candidate carries its own additional issue data.
- Fragments group nearby turns around mentions and may contain unrelated speech. Each candidate keeps separate references to speech, AI detections and fragments. The host supplies permitted local issue IDs as candidates only. A matching key alone cannot verify a historical link.
- Relations compare the mention's own turns against timed displays. A conflict indicates different keys during an overlap. It cannot resolve which task was discussed. Untimed displays remain separate.
- Change `contextAlgorithm` when recognition, alignment, time comparison or fragment rules change. The context fingerprint binds that version, the meeting, source versions, confirmed project and local access revisions. It is independent of the stored observation profile and user prompts.

### Manual observation extraction

With Issue Insights and Jira Integration active, obtain access through `services.issueInsights.meetingAccess(projectId, mid, signal)`. Call `previewAnalysis({ access, mid, signal, selection, force })` for one meeting. Optional `selection` contains a provider ID, model and reasoning effort. Omit it to use the recording’s Issue Insights selection or the current global default. The host resolves the model independently of Meeting Summary. Changing the schedule only affects new recordings. Disabling the plugin hides its schedule controls and preserves its selection. The meeting form lists the configured model and the built-in provider presets. Choose **Custom model ID…** to enter another ID. Compatible profiles display their saved model. Preview reads local data only. Review the destination, context estimate, coverage, reductions, previous attempt and reuse flag. Only after explicit confirmation call `startAnalysis` with the same arguments and the returned `formVersion`. Forced regeneration needs a preview with `force: true`. The **Extract Issue Insights** meeting tab uses registered routes under `/api/plugins/issue-insights/`, each scoped by `?meetingId=…`. GET `status` returns the latest attempt, saved-result freshness, readable counts, configured provider choices and an opaque `viewVersion` for the saved observation view. POST `preview` accepts boolean `force` with either `useDefaults: true` or explicit `provider`, `model` and `effort`. The tab prepares the default preview locally on entry. An unavailable recorded selection yields a `modelError` in status. **Settings** allows a one-run override. POST `start` requires the same selection and its opaque `formVersion`. It returns after durable admission or reuse. The tab reads status while the host finishes the request, including after navigation. A failed repeat leaves the previous result available. Counts use the fully readable meeting projection after corrections. The SQLite worker caches these aggregates by grant and saved revision. The tab reads detailed observations separately.

The [host](../src/server/issue-insights-analysis.ts) captures the provider and credentials and guards both dispatch and SQLite publication. The [request builder](../src/plugins/issue-insights/request.ts) projects all speech once, optional overlapping AI screen detections and permitted Jira candidates. The [prompt](../src/plugins/issue-insights/prompt.ts) is independent of Summary. Bump the relevant prompt, schema or request version for material changes. Never send saved observations, Summary instructions or raw credentials as model input. The [parser](../src/plugins/issue-insights/response.ts) checks references and structure. A claimed explicit reference requires a recognized key in the cited speech. For unsupported explicit or screen claims, the parser checks for a unique adjacent word pair from the candidate title in the cited rows and conflicting references or displays. Insufficient support leaves the link ambiguous for review. Structural errors such as unknown row IDs still reject the packet. Semantic accuracy requires separate evaluation.

The worker checks the reviewed candidate IDs before starting a repeat. Missing original or corrected issue IDs block replacement before the model call. A sealed additional snapshot authorizes extraction and viewing only for its own meeting. Known restrictions override it. The host can save an unfinished issue's stable ID without adding it to Analytics. Reading history and applying corrections still require current Analytics permissions. A later Analytics refresh can expose these observations by ID even after a key change. A candidate or ambiguous link needs review. The stored discussion anchor quotes real speech and keeps match method and candidate key separately.

The existing usage totals include these requests. `services.llmUsage.insights()` returns the operation subset and per-metric reporting counts. Missing counts remain unknown. Cancelled or uncertain requests can incur charges. Never retry them on startup or use a second request to repair invalid output.

### Viewing saved observations

Open **Extract Issue Insights** on a completed meeting. **Saved observations** shows the last successful result, with keys and titles from verified meeting sources or a matching local Analytics selection. Groups follow the first available discussion position. Observations follow saved speech positions and include their type and any uncertainty. Expand **Source quote** to inspect the saved speech verbatim. Times refer to the audio used for extraction and remain historical when the transcript changes or audio is removed. Unconfirmed links appear in **Unlinked observations** when they pass the same access checks.

GET `observations?meetingId=…` returns `viewVersion`, `limited` and `groups`. Each group contains either `issue: { key, title?, url? }` or `issue: null`, plus `observations`. Each observation contains `kind`, `body`, `certainty`, nullable audio-relative `atMs` and evidence entries `{ quote, atMs }`. The tab fetches this route on entry, an observed version change or **Refresh**. A version change can reflect a new result, a correction or a changed local grant. The API reads SQLite on the existing worker. It requires current meeting membership and local authorization and works with no configured AI provider.

The meeting projection checks the original and effective issue links and applied corrections before returning any text. It omits observations on inaccessible issues, those awaiting link review and rows with detected restricted keys or shared restricted evidence. `limited` distinguishes a restricted view from a saved empty result. Counts shown in a partial view refer to visible rows only. After a token change, use **Fetch issues** to confirm the same IDs again. No new extraction is required. The projection preserves saved quotes and has no access to live Jira, Summary generation or model transport.

The host stores pending and denied card keys and known IDs in `plugins/jira/denied-<hash>.json` per connection and Jira project. Include these files and the existing Analytics binding and access records in backups. A failed transport preserves previous restrictions. A direct denial or move closes access until verified again. Disabled Analytics cannot override known restrictions. Offline reads cannot detect revocations that Jira has not yet reported.

An existing matching Analytics binding retains its SQLite scope revision. New linked projects use the Jira link revision, including when Analytics first binds later. The SQLite schema and saved packets stay unchanged.

## Outgoing Webhooks

In **Settings → Plugins**, enable **Outgoing Webhooks** and save an n8n webhook URL and its **X-API-Key token**. Use HTTPS for a remote instance. An HTTP URL reachable from the application server can be used for a local self-hosted instance. When running in Docker, use the address as seen by the application container. Changing the URL requires entering a token for the new destination.

The **Meeting summary → n8n** profile sends `meeting_key`, `summary` and `model` by default. The meeting key uses the saved meeting title and its creation date in UTC+3. The model comes from the saved summary and is `null` when the result has no model ID. Use the mapping table to select fields or rename JSON keys. The preview uses sample data. Select **Reset to profile** and save to restore the default mapping.

The meeting's **Webhook** tab is visible when Outgoing Webhooks is enabled and becomes available once the meeting has a saved summary. Select **Send to n8n** after saving a webhook connection. The server allows one in-flight POST per meeting and saved summary version. If a timeout, connection loss, app interruption or ambiguous response (including HTTP 408, redirects and 5xx) leaves delivery unconfirmed, the app remembers that state for the meeting, summary version, and webhook URL across restarts. **Send again** requires explicit confirmation because the previous POST may have started the n8n workflow. The warning clears only when the app records a successful response. A rejected retry cannot resolve an earlier uncertain attempt. Redirects and automatic retries are disabled.

See [Manual external operations](manual-operation-api.md) for the required form versions, safe destination labels and client migration steps.

## Verification

Follow the [project verification rules](../AGENTS.md#checks). Run the affected plugin's tests and the relevant browser script for changes to its UI or end-to-end workflow. Browser checks use temporary data, a real local HTTP server and mock external services. Architecture tests prohibit internal/cross-plugin imports and static cycles. Add fixtures for missing data, unsafe paths/symlinks, lifecycle races, timeouts, backend auth/gating, navigation, reload and cleanup. Verify every built-in plugin when changing SDK contracts. For Screen OCR, limit this to the integration checks needed for the affected contract under the [maintenance policy](../AGENTS.md#screen-ocr--maintenance-only).

Plugin secrets belong in their own namespace in the encrypted CredentialStore document, supplied through a narrow server-created adapter. Preserve unrelated provider fields. Keep secret values out of plugins.json, scoped JSON storage and manifest metadata.
