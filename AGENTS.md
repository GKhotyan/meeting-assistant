# Meeting Assistant

Self-hosted Zoom recording, batch transcription and AI meeting summaries. Build a simple modular monolith: one repository, TypeScript/Node.js, vanilla browser JavaScript, file storage, one mandatory Compose service and the isolated recording worker.

## Structure and dependency rules

- `src/core/{meetings,recording,scheduling,transcription,summary,events}` owns business operations, durable state and orchestration.
- `src/providers/{stt,llm,meeting}` implements external-system contracts. Core imports provider types only, never concrete implementations or registries.
- `src/plugin-sdk` is the self-contained public plugin contract. `src/plugin-manager` manages lifecycle/state/hooks/events/routes. `src/plugins/index.ts` explicitly registers built-ins.
- Plugins import only their own directory and Plugin SDK. No Controller, Scheduler, Transcriptions, Summaries, Plugin Manager, CredentialStore, worker or cross-plugin imports.
- `src/infrastructure` owns credentials, settings and scoped storage. Core may use the pure redaction utility, but not concrete credential/settings stores.
- `src/server/main.ts` and `composition.ts` assemble dependencies through constructors. `routes/` handles HTTP behind shared security in `app.ts`.
- `src/worker` and root `browser-entry.ts` retain Chromium/FFmpeg/IPC capture. `public/core` hosts UI extensions; plugin bundles are built from their plugin directories.
- Avoid static cycles, including type imports. `tests/architecture.test.ts` enforces key boundaries. Prefer small interfaces and composition; no heavy DI frameworks or new mandatory infrastructure.

## Checks

`npm ci`, `npm run typecheck`, `npm test`, `npm run test:vendor`, `npm run build`, `npm run test:browser`, `docker compose config --quiet`, `docker compose build`.

Browser tests require Playwright Chromium (`npx playwright install chromium`) or `PLAYWRIGHT_CHANNEL=chrome`. FFmpeg/ffprobe is required for media tests. `npm test` recursively discovers nested `.test.ts` files. Keep all existing regression tests. Use mock transports, anonymous fixtures and temporary directories; never make paid requests or join live meetings automatically.

For local browser checks, run the full suite with `PLAYWRIGHT_CHANNEL=chrome npm run test:browser`. For focused Projects and Overview checks, run `PLAYWRIGHT_CHANNEL=chrome node tests/browser-projects.cjs`. Run these commands directly and read their output in the terminal. Run the required tests autonomously, then continue working after receiving the result until the task's acceptance criteria are met. If Codex displays a system approval prompt to run a command, suggest saving permission for that specific command.

## Compatibility and security

Preserve HTTP status/JSON/URLs, session/transcript/summary files, settings, schedules, prompts, named and UUID-only recording folders, media and sidecars. Legacy provider-less Nova-3 transcripts are Deepgram; adding explicit Deepgram must preserve historical summary fingerprints. Do not rewrite old files unnecessarily. Interrupted paid jobs never retry automatically; failed replacements retain successful results.

Preserve AES-256-GCM and both `settings/api-keys.json` and `secrets/master.key`; never reset damaged credentials or plugin state silently. Keep secrets out of browser responses, manifests, logs and errors. Plugins receive safe snapshots and their own nonsecret namespace only. Preserve Basic Auth, CSP, Origin/JSON/body checks, file readiness and symlink/traversal guards. Do not delete data or run `docker compose down -v` on a real installation.

## Extensions and scope

Add STT/LLM providers through their public types, local adapter, tests, settings mapping and server registration. Keep HTTP formats/model parameters in providers and orchestration in Core. Add a plugin in its own directory with a typed manifest, SDK-only implementation, explicit registry entry, tests and required allowlisted frontend build resources. Disabling must gate backend calls and clean up UI/resources. API v1 supports read-only meeting routes and meeting tabs; other contribution types are future work. SDK changes require checking every built-in plugin.

Read [Architecture](docs/architecture.md), [Provider development](docs/provider-development.md), [Plugin development](docs/plugin-development.md), [Refactoring plan](docs/refactoring-plan.md) and [Contributing](CONTRIBUTING.md). Keep changes within the requested feature/provider/plugin; justify changes to Core or worker. Preserve Vexa provenance, LICENSE and THIRD_PARTY_NOTICES.md. Do not commit, push, publish or modify remotes without explicit authorization.

## Presentation

Apply these standards to the UI, README, visuals and public materials for demonstrations, talks and publications.

- Use clear, concise English and consistent terminology in the UI and primary `README.md`. The existing `README.ru.md` is the documentation exception. Preserve meeting names, transcripts and other user content in the original language, and keep audio language selection available. Conversation with the project owner may remain in Russian.
- Keep typography, spacing, layout and interactive states consistent across screen sizes.
- Help first-time readers understand the project's purpose, implemented capabilities, setup, architecture and material limitations. Keep examples, screenshots, commands, links and diagrams consistent with the application.
- Distinguish implemented features from planned work. Describe external processing and local storage accurately. Explain user benefits and engineering tradeoffs in concrete terms, and support reliability and security claims with evidence.
