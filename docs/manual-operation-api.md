# Manual external operations

Clients must display the destination from the same response as the selection and submit its opaque `formVersion` unchanged. Keep it with that form, including across a confirmation dialog. Never fetch a newer version to attach to an older click. A version is neither a credential nor an idempotency key. A restart can invalidate it.

HTTP 409 means the operation could not start or needs review. Read the error, refresh the form, show the current source and destination, and require a new action. Never automatically retry a POST. If the response was lost, check status first. Existing authentication, JSON and Origin requirements still apply.

## Client migration

| Operation | Read before sending | Manual POST |
|---|---|---|
| Summary | GET `/api/sessions/{id}/summary` returns `destination`, `sourceHash`, `contextSources` and `formVersion` when available. Display the provider name, endpoint, model, effort, instructions and source labels for the next summary. An empty list means no plugin data. Match the hash to the transcription response. | Same URL with `formVersion`. Include `regenerate: true` to replace a result. For a failed or interrupted transcription, also submit the exact `previousTranscriptHash` from GET transcription. |
| Whisper and GigaAM | GET `/api/sessions/{id}/transcription`. Use the entry in `destinations` matching both the provider and audio file. Display its endpoint. | Same URL with that entry's `formVersion`, `provider`, `audioFileId`, `language` and `diarize`. The fixed Deepgram endpoint retains its existing request format. |
| Project Overview | GET `/api/projects/{id}/overview?start={utc}&end={utc}`. Use the same inclusive start and exclusive end as the question. Display `destination` and coverage. Refresh on period changes. | POST `/api/projects/{id}/overview` with `start`, `end`, `question` and `formVersion`. A period without usable summaries has no version and performs no external request. |
| Webhook | GET `/api/plugins/outgoing-webhooks/status?meetingId={id}`. Show `destination`. | With the same meeting query, POST `send` with `formVersion` for ready. For unconfirmed, ask separately about duplicate publication and POST `send-again` with `formVersion`, `confirmRetry: true` and the current `confirmation`. |
| Jira issue lookup | GET `/api/plugins/jira/issue-sources?meetingId={id}`. Display the site and source selection. | POST `fetch-issue-sources` with the same meeting query and `selections`, an array of `{ source, formVersion }` entries. Read saved results again with GET `issue-sources`. Single-source POST `issue-sources` still accepts `source` and `formVersion`. Legacy `issues` uses its own GET and POST with `formVersion` when there are OCR keys to send. |
| AI Screen Analysis | GET `/api/plugins/ai-screen-analysis/jira-issue-keys?meetingId={id}`. Show the configured model, its endpoint and the request estimate. | POST `jira-issue-keys-run` with the same meeting query, `provider`, `selection`, `formVersion` and `preview` copied from `requestPreview`. Applies to Continue too. A key change requires a fresh selection, form version and preview. |

When the summary form returns `blockedBy`, disable generation and display its message and meeting tab. The screen analysis tab can save a partial timeline or submit an explicit skip for this meeting. Submit the skip with an empty JSON object to `POST /api/plugins/ai-screen-analysis/jira-issue-keys-skip?meetingId={id}`, then read the current summary form.

Jira draft previews are read from the saved summary using GET `issue-updates`. For publishing, use the row's `publish` entry from GET `issue-updates` and display its `destination` with the draft text. POST `publish-issue-update` with the same meeting query and the reviewed `source`, `issueKey` and `formVersion`. The server validates the draft and connection before checking the Jira field and again before writing. A missing, populated or noneditable field prevents publication. If Jira does not confirm the write, inspect the issue before another attempt.

## Additional Jira issues

- GET `/api/projects/{id}/plugins/jira/additional-options` returns the linked site, project key and ID, `scopeVersion` and `formVersion`. POST to that path with `action: "statuses"` and the form version to fetch real statuses, or `action: "check"`, the form version and `config` for a one-result search. Never put JQL in the URL.
- The schedule field `jiraAdditional` accepts `null` to turn it off. An enabled configuration contains `enabled: true`, `scopeVersion`, the booleans `summary` and `insights`, plus either `mode: "statuses"` with `statusIds` or `mode: "jql"` with `jql`. Select at least one consumer. Saving validates the scope and filter locally.
- GET `/api/plugins/jira/additional?meetingId={id}` provides the meeting form, previous snapshot metadata selected cards, an optional saved filter for each list, and `projectForm` for the project actions. POST `action: "review"` with the meeting `formVersion` and `config`. Display the site, project, chosen statuses or custom query, consumer choices and replacement behavior. The server adds the project restriction. After confirmation POST `action: "fetch"` with the same configuration and returned `review`. Review again after any change or failure.
- POST `action: "select"` with `selected: "start"` or `"manual"` and the current meeting `formVersion` to switch saved results locally.

## Jira Analytics

Use `/api/projects/{id}/plugins/jira-analytics/` for the endpoints below.

| Action | Review | Submit |
|---|---|---|
| Verify project and load options | GET `form?action=discover` for a saved link, or include `key` for an explicit project selection. Show the returned destination. | POST `discover` with the same action, optional key and `formVersion`. Read the verified project using `state` and the draft catalog. Confirm it with PUT `binding` using `draftRevision`, `expectedBindingRevision` and `confirmedProjectId`. |
| Load or refresh | GET `state` for `bindingRevision`, `prefsRevision` and `catalogRevision`. Read `form` with these revisions, `action=sync` and the full requested `start` and `end` as UTC instants. Show the destination, range and completion statuses. | POST `sync` with the exact selection and `formVersion`. The server checks the approved connection, project and settings before starting. |

Both POSTs return a `runId`. Poll GET `progress?runId={runId}` until it reaches a terminal state. If submission loses its response, check GET `state` for the attempt before asking the operator to start again. Analytics does not resume a run after restart. A succeeded refresh can include a metadata warning when the snapshot was published and an auxiliary write failed. The saved revision identifies the published result.

GET `state`, `catalog`, `points` and `issue` read local data. The first points page uses the snapshot and criteria revisions from state. Subsequent pages and issue reads use the criteria revision returned with points, which binds the calculation to the requested interval and the snapshot. When coverage is partial, use `coverage.effectiveRange` for the displayed interval. A period with no verified overlap returns `additional-data-required` without points. Use the full requested interval for a manual refresh even if the chart is displaying a shorter interval.

With Issue Insights enabled, the first GET `issue` page for `view=detail` includes an opaque `insightsRevision` bound to the issue and chart selection. GET `meeting-insights` takes that revision, `issueId`, `snapshotRevision` and the chart’s `criteriaRevision`. It returns local `items` with `createdMs`, `kind` and `body` across all meeting dates. Pass an optional `nextCursor` back as `cursor` with the same selection. Reopen the drawer if the cursor expires or the selection changes.

## Webhook settings

GET and successful PUT at `/api/plugins/outgoing-webhooks/connection` return an empty `url`, a safe `destination` and an opaque `connectionVersion` for a saved connection. The label shows only the origin and a short keyed identifier, so workflows on the same host can be distinguished without exposing paths or query strings. The identifier can change after restart.

To edit mapping only, submit the current `connectionVersion`, empty `url` and `token`, and the new `mapping`. For a new URL, provide the full URL and token. Changing a token or mapping does not clear an unconfirmed delivery for that URL and summary.

## Storage and automation

The Summary form version covers active context providers and the ordered plugin fragments, including their content and metadata. The model budget may limit what fits. On HTTP 409, refresh the form and require a new user action. The server uses the reviewed snapshot throughout generation.

No migration is required. Form versions are derived on read and are never saved with results. Existing transcripts, including provider-less Nova-3, keep their original summary fingerprints. Saved text and legacy structured summaries remain available to Overview and webhook delivery. Only the text used by Overview participates in its source digest alongside meeting identity and coverage. The webhook uses the entire saved summary. Scheduled operations continue to use their captured automation plan.
