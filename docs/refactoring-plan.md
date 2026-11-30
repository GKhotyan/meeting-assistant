# Modular architecture refactoring plan

## Goal and constraints

Implement the supplied modular-monolith specification in the current checkout. Keep Node.js, TypeScript, vanilla browser JavaScript, file storage, Compose deployment, worker IPC and all existing API behavior. No commits, remote changes, real credentials, paid requests or live Zoom joins.

## Audit (2026-11-29)

The worktree was clean. Inventoried all tracked/source files (including vendor, deploy, tests and CI); runtime data is excluded from inspection. Backend entry: `src/server/main.ts`; frontend: `public/index.html`, deferred scripts and `public/app.js`; worker: `src/worker/main.ts`; browser capture: root `browser-entry.ts`. HTTP uses Node's HTTP server, shared Basic Auth, Origin/JSON/size checks, CSP and a static asset allowlist. `server/app.ts` constructs transcription, summary and settings services directly.

Controller owns session lifecycle, UUID and named recording directories, worker recovery and atomic session snapshots. Scheduler uses persisted launch claims and timezone/DST rules. Transcriptions owns both orchestration and the Deepgram streaming HTTP upload. Summary service owns persistence/fingerprints, while generation mixes orchestration and OpenAI/z.ai transport/model policies. Credentials use AES-256-GCM with a separate master key and fail closed on damage. Interrupted jobs never retry paid operations automatically.

Existing JSON: session.json, transcription.json, summary.json, schedules.json, settings.json, encrypted settings/api-keys.json. Preserve them without bulk migration. Legacy transcript provider is implicitly Deepgram. Preserve the exact legacy fingerprint for implicit/explicit Deepgram and distinguish other providers.

Baseline: npm ci, npm test, npm run typecheck, npm run build, npm run test:vendor passed (logs in /tmp/ma-baseline-*). Compose keeps project engineering-assistant, port 8088, optional bind mounts and one mandatory service. CI runs application/vendor tests and build.

## Architecture and decisions

Move domain services to core/{meetings,recording,scheduling,transcription,summary}; security/settings adapters to infrastructure; Zoom browser integration to providers/meeting/zoom. Use constructor injection and server/composition.ts to assemble concrete providers. Provider registries reject unknown/duplicate IDs. Keep batch STT distinct from any future streaming contract. LLM model policy and HTTP parameters belong to providers; summary splitting/grounding stay in core.

Plugin SDK exposes detached read-only snapshots, scoped storage/settings, typed lifecycle/events/hooks and explicit GET routes with a required meeting ID. Manager serializes state changes, persists versioned state atomically, isolates failures and bounds cooperative hooks. Missing state means disabled. Corrupt state is reported and preserved. Plugin frontend modules are allowlisted local ES modules loaded only for active contributions. Implement meeting tabs only; other UI slots remain documented future work.

## Stages and verification

- [x] 1. Audit and baseline; record architecture and risks.
- [x] 2. Move core/infrastructure and update all imports; run typecheck and regression tests.
- [x] 3. Extract Deepgram batch provider and registry; verify request/segments, descriptor cleanup and prior-result preservation.
- [x] 4. Extract LLM providers/model policies; run existing generation/grounding/context tests and fake-provider tests.
- [x] 5. Separate composition and route groups while preserving common security checks/API responses.
- [x] 6. Implement SDK/manager/scoped atomic storage; test lifecycle, restart, corruption, namespace and symlink rejection.
- [x] 7. Publish persisted events and bounded untrusted summary context; test disabled/error/timeout behavior and provenance.
- [x] 8. Add Settings catalog and controlled lazy meeting-tab modules; test enable/disable/reload and cleanup.
- [x] 9. Add self-contained Transcript Statistics backend/frontend, disabled by default; test metrics and backend gating.
- [x] 10. Complete docs and local AGENTS; recursive test discovery, architecture/cycle checks and all feasible validation. Fresh Docker image build and deployment succeeded on the later retry; initial network failures and final validation are documented below.

## Review focus

Fingerprint compatibility; retention of old successful results; worker/vendor relative paths; corrupt plugin state must not be overwritten; symlink/traversal protection; async activation/deactivation races; late frontend imports after disable/navigation; context must not displace transcript or become system instructions. Hook timeouts are cooperative, never a JavaScript sandbox. No automatic paid retries.

## Deviations and status

Keep the root browser-entry.ts and existing public script names to preserve capture and browser compatibility. No empty future modules. README.ru.md is explicitly requested and overrides the local presentation skill's single-README preference. Detailed final verification and unresolved limitations will be recorded here.


## Implementation ledger and review

Stages 2–10 are implemented, with the Docker build environment limitation recorded below. Core/provider moves and route separation retain the existing algorithms and API. Dependencies use constructor injection, a small domain event bus, structural provider selectors and MeetingReader. No new runtime dependencies, mandatory services, deployment ports or mounts were added. The worker's behavior changes are limited to import paths; browser-entry.ts and compiled paths remain unchanged.

An independent read-only architecture review identified and the implementation addressed: context causing extra paid merge requests; silent hook omissions; optional corrupt state preventing Core startup; shutdown/activation races; retained successful snapshots hidden from plugins; stale open Statistics tabs; mandatory LLM API keys in Core; and uninspected inline TypeScript type imports. Minor findings (unused lifecycle status callback, reserved `enabled` endpoint, uncancelled browser requests) were also resolved with manager-owned getStatus, route validation and AbortSignal propagation. No findings are knowingly deferred.

Corrupt plugin state now preserves bytes, disables extensions and exposes a sanitized recovery error while Core starts. Hooks return an explicit fragments/warnings envelope. Core admits context separately for source/merge requests without changing original source chunks or merge groups. Accepted provenance and omission warnings survive persistence and appear in Summary UI. Lifecycle start/toggle/close is serialized; shutdown awaits cleanup. Statistics polls only while mounted and preserves the previous successful transcript during a failed replacement.

The architecture test checks all application static import edges including TS import-type nodes and detects cycles. It found a pre-existing Zoom connection/login-driver type cycle; extracting provider-local types removed it. Core can import the pure redaction utility, a deliberate technical exception to the infrastructure restriction.

## Actual directory layout

```text
src/
  core/{meetings,recording,scheduling,transcription,summary,events}/
  providers/
    stt/{types.ts,registry.ts,deepgram/}
    llm/{types.ts,registry.ts,model-policy.ts,chat-provider.ts,check.ts,openai/,zai/}
    meeting/zoom/
  plugin-sdk/{index,manifest,lifecycle,context,hooks,events,ui}.ts
  plugin-manager/{registry,manager,state-store,hook-runner}.ts
  plugins/{index.ts,transcript-statistics/{manifest.ts,backend/,frontend/,README.md}}
  infrastructure/{security,settings,storage}/
  server/{main.ts,composition.ts,app.ts,routes/}
  worker/
public/{index.html,app.js,meeting.js,meeting-summary.js,core/plugins.js,plugins/,...}
scripts/{test.cjs,browser-tests.cjs,runtime-smoke.cjs}
tests/{architecture.test.ts,providers/,plugins/,support/,...}
docs/{architecture.md,provider-development.md,plugin-development.md,refactoring-plan.md,...}
vendor/vexa/
deploy/
.github/workflows/
```

Root and six scoped AGENTS.md files, CONTRIBUTING.md, README.md and requested README.ru.md are present. LICENSE is unchanged; Vexa attribution is retained and its redaction-import move is documented. No empty future modules were created.

## Material deviations from the proposed structure

- Keep existing core browser filenames in public/ rather than mechanically moving stable scripts; only the extension host lives in public/core/. Plugin source stays within its plugin directory; esbuild emits its allowlisted ESM bundle into ignored public/plugins/.
- Keep model policy and bounded HTTP code shared inside the LLM provider layer, with separate OpenAI/z.ai modules. This avoids duplicating already identical Chat Completions parsing without leaking wire parameters into Core.
- Keep security/settings adapters under infrastructure/; provider authentication-check HTTP code lives under providers/. Core retains existing file persistence logic rather than introducing unnecessary repositories for each JSON file.
- Keep constructor-compatible test adapters under tests/support/ so existing regression scenarios remain intact while production Core receives explicit provider contracts.
- Co-locate event dispatch in Manager and use a small Core DomainEvents observer list. A separate event-dispatcher file or hook framework would add indirection without new behavior.
- Support only real meeting-tab contributions and read-only fixed meeting routes. Other UI slots, plugin dependency resolution and secret-bearing plugin configuration remain documented contract extensions, not unfinished user features.
- Preserve both README languages because the task explicitly requests README.ru.md, overriding the presentation skill's default single-README rule.

## Initial refactoring checks (before deployment retry)

- Baseline: npm ci, typecheck, 197 original application tests, vendor tests and build passed.
- Refactoring: typecheck, 218 application tests (197 retained + 21 new), vendor tests and production build passed. Full final rechecks are recorded below.
- Browser: new real-HTTP plugin smoke passed activation/disable/fallback, lazy imports, reload/restart, polling/cleanup, CSP, desktop/mobile and base tabs. The full 10-scenario aggregate passed after portability fixes to older Docker-only fixtures: plugins, workspace, transcription, summary, Deepgram settings, AI settings, recording files, schedules, attempts and Zoom settings. Desktop/mobile plugin and catalog screenshots were visually inspected; a mobile tab-label overlap was corrected and regression-tested.
- Native and Linux-container runtime smoke passed compiled main startup, health, plugin catalog disabled by default, sessions, expected worker/capture assets and SIGTERM shutdown. The compiled worker also started and handled stop-before-start over IPC without a browser or Zoom join. A network-isolated Linux-container plugin browser smoke passed against the new compiled artifacts. Container smoke uses new compiled artifacts with a cached existing dependency image and no network; it is **not** a successful fresh production image build.
- docker compose config --quiet passed. docker compose build failed twice at npm ci with Docker network ECONNRESET, including an escalated retry. No production container was recreated or stopped; runtime data was never mounted in tests. Retry the unchanged Docker build once the Docker npm network is functional.
- No paid API calls, live Zoom joins, commits, push, remote changes or destructive data operations were performed.

## Manual acceptance

After Docker networking is restored, rebuild the actual production image. On a backup-backed installation, inspect a legacy recording/transcript/summary, provider preferences and credentials, and scheduled-meeting settings. Confirm Statistics enable/disable and an existing summary's freshness in the deployed UI. A real Zoom capture and optional paid STT/LLM smoke require the owner's deliberate action and were not part of automated checks. No claim is made about provider account balance/access or Zoom admission from mock tests.


### Final review outcome

Independent architecture review findings have been resolved and exercised by the focused suites and full application/browser regressions. The deployment smoke command is now `npm run test:smoke`; CI runs it after build, installs Chromium, runs the full browser suite and validates Compose. Architecture/SDK/provider/plugin tests are part of recursive `npm test`, not separate optional checks. Dockerfile, Compose, tsconfig, dependency lockfile and LICENSE need no functional changes: their existing layout and deployment remain valid.

The initial environment limitation was Docker npm ECONNRESET. It was resolved on the later deployment retry described below; the actual production Dockerfile now builds successfully.

### Final command results

| Command | Result |
| --- | --- |
| `npm ci --no-audit --no-fund` | Passed; existing transitive deprecation notices, no dependency additions |
| `npm run typecheck` | Passed |
| `npm test` | Passed: 218/218 (197 original + 21 new) |
| `npm run test:vendor` | Passed: 12 join checks + 3 admission checks |
| `npm run build` | Passed: TypeScript, capture IIFE and plugin ESM bundle |
| `npm run test:smoke` | Passed: compiled main startup/shutdown and compiled worker IPC |
| `PLAYWRIGHT_CHANNEL=chrome npm run test:browser` | Passed: all 10 scenarios |
| `docker compose config --quiet` | Passed |
| `docker compose build` | Passed on deployment retry; earlier two attempts failed with npm ECONNRESET |
| Linux cached-image, network-disabled runtime and plugin-browser smoke | Passed with new artifacts mounted from an isolated temporary directory |
| `git diff --check` | Passed |

Final local logs: `/tmp/ma-final-install.log`, `/tmp/ma-final-typecheck.log`, `/tmp/ma-final-tests.log`, `/tmp/ma-final-vendor.log`, `/tmp/ma-final-build.log`, `/tmp/ma-final-smoke.log`, `/tmp/ma-browser-regression.log`; Docker failure logs: `/tmp/ma-docker-build.log`, `/tmp/ma-docker-build-retry.log`. These are local verification artifacts, not repository dependencies.


## Deployment completion — 2026-11-29

The owner confirmed there were no active recordings, requested a verified backup, and explicitly authorized the build and container update.

- Verified backup: `/Users/georgy/Documents/meeting-assistant-backups/meeting-assistant-20261129T184646Z.tar.gz`, with SHA-256 sidecar. Includes data, encrypted credentials, master key and Compose configuration. All 56,644 archived files verified; archive permissions 0600. The application was paused only during snapshot creation and resumed afterward.
- `docker compose build` succeeded through the original Dockerfile, including npm ci, TypeScript, capture/plugin bundles and production pruning. New image: `sha256:7b3bd53dee92f11544852d88a237c570494260c893c1d950f5d66ba4c8d06994`.
- Isolated network-disabled runtime smoke against this exact new image passed main startup/health/shutdown and compiled worker stop-before-start IPC, without joining Zoom.
- Previous image retained as `engineering-assistant:pre-modular-96cfcee6b3e1` for rollback.
- `docker compose up -d` recreated the application container using the new image. Existing project name, bind mounts and localhost:8088 remain unchanged. Container is running and healthy.
- Live read-only checks: health OK; 33 existing sessions visible; 3 saved transcriptions and 2 saved summaries readable; sampled audio/screenshot downloads successful. STT/LLM configuration metadata remains configured. Plugin catalog lists Transcript Statistics v1.0.0 disabled by default; its functional endpoint rejects requests with 409.
- Before/after inventory: all 56,643 existing data files retained, no metadata changes or new files detected, and all checked session/transcription/summary JSON, credentials, master key, recording settings and schedule hashes unchanged.
- No plugin was enabled on production, no paid requests or real Zoom joins were performed, and no commits/push occurred. Live recording and provider account access remain optional manual acceptance checks.

The earlier Docker build blocker is resolved. Deployment build log: `/tmp/ma-deploy-build.log`.
