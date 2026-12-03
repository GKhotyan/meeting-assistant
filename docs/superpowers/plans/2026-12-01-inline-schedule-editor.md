# Inline Schedule Editor Implementation Plan

**Goal:** Replace a schedule card with its editor until Save changes or Cancel.
**Architecture:** Reuse the single form, provide a home position for creation, reconcile list nodes while retaining the active form and focused controls.
**Tech Stack:** Existing vanilla JavaScript, HTML/CSS and Playwright.
**Spec:** docs/superpowers/specs/2026-12-01-inline-schedule-editor-design.md

## Constraints and review focus

Preserve drafts/focus on polling, card order, direct links, project assignment, errors, mobile layout and existing HTTP/storage behavior. Preserve all unrelated working changes. No commit/push. Deploy from this worktree using existing data mounts.

## Task: Inline editor

- [x] Extend browser-schedules.cjs to assert card replacement/order, polling focus/draft retention, cancel/save, unchanged UUIDs and project assignment; update existing edit-button labels in browser-projects.cjs.
- [x] Run focused test and observe failure before changing production code.
- [x] Update public/app.js and index.html to move the shared form and reconcile list children; add inline spacing in style.css.
- [x] Run focused browser checks, typecheck, application tests, build and browser regressions. Review the diff.
- [x] Build and deploy Docker image with rollback tag and metadata backup; verify health, exact assets and existing data.

## Verification ledger

Initial browser assertion failed before implementation. Focused schedule test passes card replacement, order, polling draft/focus, save failure/retry, project assignment, cancel, mobile layout and direct-link editing. Review identified external deletion removing the singleton form; added regression, observed failure without guard and pass with guard. Typecheck, 226 application tests, build, runtime smoke and all 12 browser scenarios passed; final deletion guard received a focused retest. Mobile screenshot inspected. Docker asset hashes match final working files. No commits or pushes.

Deployed image `00f37079d90d` to localhost:8088. Health is healthy; served HTML/JS/CSS match the working tree exactly. All 5,359 original metadata hashes remain unchanged: 37 meetings, 4 schedules, 18 transcripts and 18 summaries. Verified metadata backup is under `data/migrations/pre-inline-schedule-20261201T104025Z`; previous image retained as `engineering-assistant:before-inline-schedule-20261201`.
