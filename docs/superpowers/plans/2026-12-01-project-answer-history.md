# Project Answer History Implementation Plan

**Goal:** Add durable, project-isolated snapshots to the current Ask workflow.
**Spec:** docs/superpowers/specs/2026-12-01-project-answer-history-design.md
**Architecture:** Core history store with one safe atomic JSON file per answer, injected into ProjectOverviews at composition; project-scoped routes; paginated browser history with lazy details. No new dependencies.

- [x] Add failing store/service tests for persistence, ordering/pagination, project isolation, snapshot independence, guarded paths and failed save retaining the answer.
- [x] Implement core/projects/answer-history.ts, save after answer validation, and wire it through composition and project routes.
- [x] Replace the single answer area with History, lazy expansion, Copy answer, inline delete confirmation, pagination and unsaved-answer fallback.
- [x] Extend API and Projects browser tests: two questions/different periods, reload/no model calls, other-project access/delete rejection, deletion/reload/restart, frozen snapshots, clipboard, provider/save/delete errors and paging.
- [x] Run typecheck, application tests, build and Projects browser scenario; inspect screenshots and request scoped review. Record outcomes and leave all changes local.

## Verification ledger

Preserved 27 pre-existing modified/untracked files in a verified archive before changes. Typecheck, 236 application tests, build and the Projects browser acceptance scenario passed. The browser test covers two periods, creation order/expansion, actual date ranges, exact clipboard text, reload without extra mock LLM calls, foreign-project get/delete rejection, inline cancel and failed/successful delete, server restart with the same root, frozen coverage after new summaries, source metadata after meeting deletion, invalid/provider errors, unsaved-answer fallback on real test filesystem failure, and page-size loading. Scoped independent review found no issues. Desktop/mobile screenshots inspected; removed an inherited mobile question width constraint and added disclosure markers, and the final Projects browser recheck passed. Docker image/container were not rebuilt, restarted or otherwise changed.

Final status: all requested checks passed, updated mobile screenshot visually verified, no commits/push/deployment. The current Docker image and container were not touched.
