# Meeting Assistant

Self-hosted Zoom recording, batch transcription and AI meeting summaries. Build a simple modular monolith: one repository, TypeScript/Node.js, vanilla browser JavaScript, file storage, one mandatory Compose service and the isolated recording worker.

## Structure and dependency rules

- `src/core/{meetings,recording,scheduling,transcription,summary,events}` owns business operations, durable state and orchestration.
- `src/providers/{stt,llm,meeting}` implements external-system contracts. Core imports provider types only, never concrete implementations or registries.
- `src/plugin-sdk` is the self-contained public plugin contract. `src/plugin-manager` manages lifecycle/state/hooks/events/routes. `src/plugins/index.ts` explicitly registers built-ins.
- Plugins import only their own directory and Plugin SDK. No Controller, Scheduler, Transcriptions, Summaries, Plugin Manager, CredentialStore, worker or cross-plugin imports.
- `src/infrastructure` owns credentials, settings, scoped storage and shared Chromium launch code in `browser/`. Core may use the pure redaction utility, but not concrete credential/settings stores.
- `src/server/main.ts` and `composition.ts` assemble dependencies through constructors. `routes/` handles HTTP behind shared security in `app.ts`.
- `src/providers/meeting/zoom/join/` owns Zoom entry, admission, leave and removal monitoring. The isolated worker owns capture and IPC. Keep root `browser-entry.ts` and `src/worker/capture/` browser-only. `public/core` hosts UI extensions; plugin bundles are built from their plugin directories.
- Avoid static cycles, including type imports. `tests/architecture.test.ts` enforces key boundaries. Prefer small interfaces and composition; no heavy DI frameworks or new mandatory infrastructure.

## Checks

Start with the checks that cover the change and its direct consumers. Widen local verification when a shared contract changes or a focused check reveals a wider impact.

- For an isolated plugin, provider, or Core module change, run its relevant unit or integration tests directly. Run `npm run typecheck` for TypeScript changes. For example, run `node --import tsx --test tests/plugins/jira-issue-updates.test.ts` for Jira update preview changes.
- For a UI change, build the assets if needed and run the relevant browser script. If the change crosses module boundaries, verify the affected workflow through its normal entry point.
- For changes to shared contracts, persistence, security, or application startup, run the full `npm test` suite and the integration checks for affected consumers. Add the build, browser, Zoom (`npm run test:vendor`), or container checks when the changed behavior depends on them.
- Verify Compose or Docker changes with the applicable configuration, build, and runtime checks. Use the `standard` target for routine verification. Rebuild and restart the running local app when the task calls for applying the change to that instance.
- For documentation-only changes, check the diff, links, and any changed commands or examples.

CI remains the broad verification gate. Preserve existing regression tests and CI checks.

Browser tests require Playwright Chromium (`npx playwright install chromium`) or `PLAYWRIGHT_CHANNEL=chrome`. FFmpeg/ffprobe is required for media tests. `npm test` recursively discovers nested `.test.ts` files. Keep all existing regression tests. Use mock transports, anonymous fixtures and temporary directories; never make paid requests or join live meetings automatically.

For local browser checks, use `PLAYWRIGHT_CHANNEL=chrome`. Use `PLAYWRIGHT_CHANNEL=chrome node tests/browser-projects.cjs` for Projects and Overview. The full suite (`PLAYWRIGHT_CHANNEL=chrome npm run test:browser`) includes the Screen OCR browser scenario. Apply the scope below when choosing local checks. Run the required tests autonomously, read their output in the terminal, and continue until the task's acceptance criteria are met. If Codex displays a system approval prompt to run a command, suggest saving permission for that specific command.

## Screen OCR — Maintenance Only

Classic Screen OCR (Tesseract/Python) is in maintenance-only mode. No further feature development is planned. LLM-based AI Screen Analysis is the primary direction for image analysis.

- Preserve existing functionality, source code, tests, result formats and compatibility with historical data.
- Add OCR features only at the project owner's explicit direction. Do not proactively refactor the OCR implementation, optimize recognition accuracy or performance, tune image processing or dictionaries, or conduct a dedicated technical audit of the implementation.
- When a task leaves OCR unaffected, skip standalone Python OCR tests, recognition accuracy checks and dedicated OCR browser scenarios. Use the Docker `standard` target for routine project verification. Skip OCR image rebuilds and the dedicated OCR container matrix during routine local verification.
- Keep existing tests and CI checks. Time or token savings alone do not justify removing tests or disabling CI checks.

When a change directly affects Screen OCR, its dependencies, the shared Plugin SDK, storage interfaces, security, the Docker runtime or another shared contract that OCR relies on, run only the minimum integration verification needed for the affected behavior.

OCR issues that do not affect security, data integrity or core Meeting Assistant functionality do not block a release of the main product.

These restrictions apply only to classic Screen OCR. AI Screen Analysis, other LLM-based image analysis, screenshot capture, Jira Integration and use of saved OCR results retain their normal scope.

In audit and verification reports, explicitly record that in-depth verification of classic Screen OCR is out of scope under AGENTS.md. List any targeted integration checks performed under the exception above.

## Compatibility and security

Preserve HTTP status/JSON/URLs, session/transcript/summary files, settings, schedules, prompts, named and UUID-only recording folders, media and sidecars. Legacy provider-less Nova-3 transcripts are Deepgram; adding explicit Deepgram must preserve historical summary fingerprints. Do not rewrite old files unnecessarily. Interrupted paid jobs never retry automatically.

Manual external operations must use the exact source and configuration version the user reviewed. Show the effective destination safely, reject stale or missing versions before starting work, and use the validated snapshot for transport. A change to the recipient or any material parameter requires a fresh selection. Keep scheduled plans independent.

Keep the latest processing attempt separate from the last successfully saved result and its source version. A failed, cancelled or interrupted attempt must leave that result readable, including after a restart. Replace it only after the new output passes validation and is saved atomically. Report freshness against the saved result’s inputs independently of the attempt status.

Preserve AES-256-GCM and both `settings/api-keys.json` and `secrets/master.key`; never reset damaged credentials or plugin state silently. Keep secrets out of browser responses, manifests, logs and errors. Plugin context provides safe snapshots and scoped nonsecret storage. The built-in Jira and Outgoing Webhooks backends each receive their own connection and token through a dedicated adapter. The host retains LLM credentials and exposes only the approved analysis operations. Plugin SDK boundaries apply to trusted repository code in the server process. Preserve Basic Auth, CSP, Origin/JSON/body checks, file readiness and symlink/traversal guards. Do not delete data or run `docker compose down -v` on a real installation.

## Extensions and scope

Add STT/LLM providers through their public types, local adapter, tests, settings mapping and server registration. Keep HTTP formats/model parameters in providers and orchestration in Core. Add a plugin in its own directory with a typed manifest, SDK-only implementation, explicit registry entry, tests and required allowlisted frontend build resources. Disabling must gate backend calls and clean up UI/resources. API v1 supports registered meeting GET/POST routes, scoped settings GET/POST/PUT routes, meeting tabs, settings contributions, lifecycle and event hooks, summary-context hooks and explicit schedule automation steps. See the [built-in permissions matrix](docs/plugin-development.md#built-in-plugin-permissions). SDK changes require checking every built-in plugin.

Read [Architecture](docs/architecture.md), [Provider development](docs/provider-development.md), [Plugin development](docs/plugin-development.md) and [Contributing](CONTRIBUTING.md). Keep changes within the requested feature/provider/plugin; justify changes to Core or worker. Preserve LICENSE, upstream attribution and modification notices. Keep source revisions, original paths, local paths and changes current in THIRD_PARTY_NOTICES.md. Do not commit, push, publish or modify remotes without explicit authorization.

Keep working notes, audit reports, draft specs, implementation plans and benchmark results in `docs/local/`. Keep one-off diagnostic scripts in `scripts/local/`. Both directories are gitignored, along with Superpowers output. Put lasting architecture decisions and contributor instructions in the maintained project documentation.

## Presentation

Apply these standards to the UI, README, visuals and public materials for demonstrations, talks and publications.

- Use clear, concise English and consistent terminology in the UI and primary `README.md`. The existing `README.ru.md` is the documentation exception. Preserve meeting names, transcripts and other user content in the original language, and keep audio language selection available. Conversation with the project owner may remain in Russian.
- Keep typography, spacing, layout and interactive states consistent across screen sizes.
- Help first-time readers understand the project's purpose, implemented capabilities, setup, architecture and material limitations. Keep examples, screenshots, commands, links and diagrams consistent with the application.
- Distinguish implemented features from planned work. Describe external processing and local storage accurately. Explain user benefits and engineering tradeoffs in concrete terms, and support reliability and security claims with evidence.
