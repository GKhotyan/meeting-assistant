# Project answer history

Implement the supplied history requirements on feature/projects, preserving the existing uncommitted changes (verified snapshot /tmp/ma-before-answer-history-20261201T115330Z). No deployment, commit or push.

Persist one immutable JSON snapshot per successful validated model answer under project-answer-history/<projectId>/<timestamp-uuid>.json. Include ID, project, original question, answer, creation/request time, ISO start-inclusive/end-exclusive period, included/total coverage, cited IDs and meeting link metadata. Reuse local file storage, private permissions and atomic rename, with bounded no-follow reads and directory symlink guards. Never recompute saved answers from current summaries. Failed/invalid/empty generations do not create history. A persistence failure returns the validated answer with a visible not-saved warning.

Expose project-scoped GET overview/history (page/limit), GET overview/history/:id and DELETE overview/history/:id under the existing project route/security. Check project existence before history access. Return only list metadata for the selected page, newest first; load snapshots on expansion. Missing/corrupt storage is not silently reset.

Place History below the existing question form. Each row shows question, request date and concrete period dates. On generation, refresh page one and expand the returned saved snapshot. Details contain answer, frozen coverage/sources and Copy answer; browsing never changes the question/range draft or calls LLM. Unsaved answers are visible in a transient expanded record. Delete uses an inline confirm/cancel; failures retain the row. Pagination follows existing Previous/Next conventions. Preserve no-summary, loading/manual retry, local source links and late-response isolation.
