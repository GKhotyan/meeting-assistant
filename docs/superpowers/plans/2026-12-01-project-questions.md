# Project Questions Implementation Plan

**Goal:** Replace fixed Overview sections with independent questions over project meeting summaries.
**Spec:** docs/superpowers/specs/2026-12-01-project-questions-design.md
**Architecture:** Reuse ProjectOverviews, existing route/provider JSON mode and browser period controls; return answer plus allowlisted source IDs. No new storage or dependencies.

## Tasks

- [x] Extend existing tests/projects/overview.test.ts and tests/api.test.ts for question validation, prompt forwarding, encoded byte budget, independent requests, no-summary handling and strict citations. Observe failure before implementation.
- [x] Adapt src/core/projects/overview.ts prompt/validation/result while preserving selection, limits and locking.
- [x] Update public/index.html, project-overview.js and style.css with question, answer, coverage, sources, Copy answer and retry/loading states.
- [x] Extend tests/browser-projects.cjs using the exact two Russian questions, same period/project, source isolation, distinct answers, links and clipboard-only text. Retain all existing date/DST/membership/error regression coverage.
- [x] Run typecheck, application tests, build and Projects browser scenario; inspect desktop/mobile screenshots and request scoped review. Record outcomes. Leave changes local; do not rebuild or deploy the production container.

## Verification

Six focused question tests were observed failing before the implementation and passing afterward. Typecheck, 233 application tests and build passed. Projects browser scenario passed the exact two supplied questions, independent prompts, same date range and project, exclusion of other projects and out-of-period summaries, different answers, coverage, both source links, invalid-citation rejection, manual retry and exact clipboard contents. Desktop/mobile screenshots inspected; textarea styling adjusted to match application fields, and the final Projects browser recheck passed. Scoped independent review found no correctness/security/requirements issues. Model behavior is tested with mock transport; no paid calls were made.

All changes remain local in feature/projects. No container rebuild, deployment, real-data writes, commit or push was performed for this iteration.
