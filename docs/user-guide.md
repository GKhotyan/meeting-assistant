# Meeting Assistant user guide

See the [quick start](../README.md#quick-start) for a first recording and the [deployment guide](deployment.md) for access, backups and data transfers.

## Recording modes

| Mode | Audio | Visuals |
| --- | --- | --- |
| Video | Separate `audio.webm` | `screen.mp4`, 1920 × 1080 at 15 fps, without audio |
| Screenshots | Separate `audio.webm` | JPEG every 15 seconds, with timing metadata |
| Audio only | `audio.webm` | None |

Screenshot mode crops to the shared screen when the worker detects it. It captures the full meeting screen otherwise. Overlays and thumbnails inside the capture region remain visible. Video captures the whole virtual Zoom screen.

The Zoom bot joins with its camera and microphone off. It leaves after two uninterrupted minutes alone if participant counts are available. Supported inputs include standard Zoom `/j/<id>` and `/wc/...` links.

Each session has its own directory, such as `Product_Standup_<session-id>` for a scheduled meeting or `Meeting_<session-id>` for a manual recording with the default meeting name. The complete meeting name is saved as `meetingName` in `session.json`, fixed at launch even if the schedule is renamed later. Folder prefixes replace spaces and unsafe path characters with underscores and are length-limited. Each folder keeps its session UUID. Older UUID-only folders remain supported.

```text
data/recordings/<meeting-name>_<session-id>/
  session.json      # Session state and timing metadata
  audio.webm        # Finalized Opus audio
  audio-parts/      # Recovery chunks kept until verified manual cleanup
  worker.log        # Connection and recording diagnostics
```

Depending on the selected mode, it also contains video or screenshots with `.jpg.json` sidecars. Sidecars include `capturedAtMs`, `captureCompletedAtMs`, `audioStartedAtMs`, and `audioOffsetMs`. Timing uses recording clocks and a capture window, so offsets are approximate. Files marked `.partial` are unfinished output.

## Projects

Open **Projects** in the sidebar to create your first project. A new installation starts with an empty project list. Open a project to browse its recordings from newest to oldest. **Rename** keeps the same project link and recording history.

To include a recurring meeting, open **Schedule**, edit the meeting, choose its **Project**, and save. Its past and future recordings are grouped by the saved schedule ID. Moving the schedule moves its whole history. Selecting **No project** clears the assignment. Deleting the schedule keeps its recordings in their last project and lets you edit them individually.

For a one-off meeting, choose a project in **Record a meeting**, or open the recording later and change **Project**. Older recordings without a saved schedule link can also be assigned individually. All recordings remain accessible from **Meetings**.
### Ask questions across meetings

Open a project’s **Overview**, select a period and ask a question such as “Which blockers came up this week, and which are still open?” Overview uses usable saved summaries for that project and period. It reports source coverage and saves successful answers with links to the meetings the model cited. Each question runs independently. Prior answers stay in history. If the selected period and question exceed the model’s context budget, choose a shorter period or a shorter question.

![Project Overview showing a saved answer, coverage of two meetings and links to both sources](images/project-overview.png)

*Project Overview with fictional meeting summaries and a simulated model response.*

Overview works from a date-bounded set of summaries. Separate document ingestion and vector search are outside its current scope.

### Jira issues

Enable Jira Cloud and link the local project to Jira. On the meeting's **Jira** tab, review the site and select **Fetch issues**. The tab shows detected references, loaded cards and their sources. **Settings → Issue references** shows the keys and allows a lookup from one source. Opening the tab reads saved data locally. Fetching cards uses Jira and does not start an AI operation.

For a recurring meeting, turn on **Include additional Jira issues** and select statuses. Choose which AI operations may receive details from those candidates. Open **Advanced settings** to use **Custom JQL**. Jira loads this list when the recording starts. Being a candidate or appearing on screen does not establish that an issue was discussed.

For one completed meeting, open **Jira → Settings** and use **Fetch current issues** to load current Jira data. This selects a manual list for that meeting. **Use issues from meeting start** restores the original list when available.

### Jira Analytics

Jira Analytics shows how long completed Jira Cloud issues spent in selected workflow statuses. The **Cycle Time Scatterplot** and its KPIs work on projects with or without meetings and use no AI provider.

1. Enable **Jira Analytics** in **Settings → Plugins**. It starts disabled. Use the existing **Jira Cloud** connection. If you need to create one, enable **Jira Cloud** and save the site, account email and token there. Once the connection is saved, Jira Cloud can be disabled independently.
2. Open **Projects → your project → Analytics**. Use the suggested Jira project link or enter a Jira project key when there is no link. Choose **Load project settings**, review the verified site and project, and select **Use this project**.
3. Review **Completion statuses**, which define what counts as finished, and **Cycle time statuses**, which define the time to count. Select a period and choose **Load Jira data**. If the project has too few statuses, use **Load project settings** again after updating the workflow in Jira. Subsequent **Refresh** operations show the destination, full requested period and completion selection for review. Each confirmed refresh fetches the complete set of candidates and their histories for that selection.

Use **Last 30 days**, **Last 3 months**, **Last 6 months**, **Last 12 months**, or **Custom range**. Presets include today in the browser's time zone. Custom dates include both selected days. When the snapshot covers part of the selected period for all selected completion statuses, the chart shows the verified interval. The date range and **Calculation details** show which data was used. A verified period with no completions shows zero. A period entirely outside the verified interval shows **Additional data required**. For a newly selected completion status that requires more data, the tab can show the previous selection with its saved criteria and actual dates until you refresh. Opening the tab, changing periods and filters, hovering, and opening issue details use local data. Jira requests occur only during explicit project discovery or a confirmed load or refresh.

Cycle Time sums actual elapsed calendar time in the selected working statuses, including nights, weekends, and repeat visits after reopening. The completion date is the last entry into the selected completion group for an issue still in that group. A move within the group keeps that date. Work before the selected period can count when the completion falls within the period. Completion statuses never contribute working time. Subtasks are excluded and Epic types are hidden by default.

Each dot represents one issue. The horizontal axis shows completion date and the vertical axis shows Cycle Time in days. Use the sidebar to change issue types, priorities, resolutions, working and completion statuses, or visible percentile lines. **Issues filtered out** counts each otherwise usable issue hidden by a filter once. Technical exclusions count issues for which the chart could not produce a usable result, for example when a verified status history has gaps. A period can also have zero eligible completions.

The KPIs and visible lines use the same filtered sample. Nearest Rank sorts the durations and takes the observation at the rank rounded up. For example, with 0.25, 1, 2 and 9 days, P50 is 1 day and P85 is 9 days. Changing line visibility leaves the sample intact. Treat high percentiles cautiously when few issues are visible.

Hover over a point for a quick view, then select it to open the issue drawer. **Time by status** shows the duration and share of Cycle Time for each included status. **Status history** lists the visits in order and marks which visits contribute to the total. The drawer can open the issue on the verified Jira site.

With Issue Insights enabled, a darker outline marks scatterplot points with readable, up-to-date observations. Open the point to see **Meeting Insights** below **Status history**. The drawer loads them locally as soon as you open it. It includes meetings before work started and after completion, even outside the chart dates. The newest meetings appear first. Each row shows the local meeting date, observation type and saved text in its original language. Use **Show more** for older observations. A blocker describes what was discussed at that meeting. Check Jira for the current status.

The app saves one local JSON snapshot per local project, Jira connection and Jira project, up to 64 MiB. Refresh when the displayed data is stale. Choose a shorter period if the snapshot exceeds the limit. To recover damaged or unsupported data, run a new manual load or refresh with the existing settings. Failed refreshes preserve the last valid snapshot, subject to access restrictions.

The app is for one trusted operator. Cached issues reflect the service account's last Jira access check. Offline viewing cannot detect later Jira permission changes. A refresh applies confirmed access restrictions to local views, even if the new snapshot cannot be saved. [Deployment and local data](deployment.md#local-storage-and-shutdown).

## Recurring meetings

Choose when the bot joins each recurring meeting, with separate weekdays, times, time zones, and recording modes. This example shows two fictional schedules.

![Recurring meeting schedules with fictional standup and design review meetings](images/schedule.png)

Open **Schedule → Add meeting**, enter a meeting name, bot name (default **Engineering Assistant**), and Zoom link, select one or more weekdays, and choose the local time, IANA time zone (default `Europe/Moscow`), and recording mode. Rules can be edited, paused, resumed, or deleted. Deleting a rule keeps its existing recordings.

Each rule saves its own bot name, which can be changed when editing the meeting and is used for automatic launches independently of Settings. Existing rules without a bot name use **Engineering Assistant**.

The list shows the bot name, next launch, and most recent attempt. The service checks every ten seconds and launches within the scheduled minute. If another meeting is still active, the scheduler skips the new occurrence. Launches missed by a minute or more while the host was asleep or the service was stopped are skipped too. The service and Docker must stay running, but the browser page can be closed.

Open **AI processing** to set **Meeting Summary** and **Issue Insights** independently. Leave **Use global settings** selected to use the current provider and model from **Settings → AI models** when preparing each manual request. To customize an operation, select its provider, then a model or **Custom model ID…**. Reasoning effort appears for models with multiple choices. A compatible profile supplies its own model and server. When Issue Insights is disabled, the schedule hides its controls and keeps its selection.

Both scheduled recordings and **From Schedule** copy custom choices at launch. Editing the schedule changes future recordings. Older recordings without a custom choice and manual recordings without a schedule use the current global settings. Automation keeps the plan prepared at recording launch. Selecting a model never enables a step.

On the meeting’s **Summary** or **Extract Issue Insights** tab, review the next model and destination. Use **Settings** for a one-run change or **Reset selection** to return to the meeting default. The saved result retains its original model. If a key is missing or a compatible profile changes server or model, choose an available configuration before sending data. Recording remains available.

With Issue Insights and Jira Integration enabled, open **Extract Issue Insights** on a transcribed meeting linked to Jira. The tab checks local sources and model capacity. Review the input estimate and warnings, then select **Extract Issue Insights**. Repeat extraction requires confirmation. This operation always starts manually.

Each recurring meeting has an optional **Summary prompt** section. Enter a **Summary prompt** in any language, use **Insert example** for a starting point, or open **Expand editor** for longer instructions. Empty text uses the default instructions. Custom prompts support up to 8,000 characters. **Save meeting** saves the prompt with the schedule, while **Cancel** discards changes. The expanded editor keeps its own draft. Choose **Use instructions** to apply it to the meeting form or cancel to discard it.

At recording launch, the application saves the schedule ID and a fallback instruction snapshot in `session.json`. Each manual summary generation, including **Generate again** for an existing linked recording, uses the latest instructions saved in that schedule. Editing instructions does not change a running job or an already saved summary. If the schedule is deleted, generation falls back to the recording’s saved instructions, or the default when no snapshot exists. Legacy recordings can be linked from the schedule’s recorded last-launch session ID. Scheduling and saving prompts do not send content to OpenAI or z.ai or generate summaries.

Rules and launch claims live in `data/schedules.json` and survive container recreation. Time zones are independent of the container's clock zone. The scheduler skips nonexistent local times during daylight-saving transitions and runs repeated local times once.

### Schedule automation

Open **Schedule → Automation** to choose processing steps. Automation is off by default. Available steps include Deepgram transcription, summary generation and steps from enabled plugins. The Jira fetch step uses a classic Screen OCR timeline. For the AI Screen Analysis and Jira Cloud combination, review the detected keys and fetch issue details manually before generating the summary.

For a manual launch, choose a template under **Record a meeting → From Schedule**. The form shows the template's automation steps. They run after the recording completes if automation is enabled, even if recurring launches are paused. Summary generation uses the template's instructions and model selection. The recording keeps a copy of both from launch in case the template is deleted. The recording uses the project chosen in the form. Editing the Zoom link clears the selected template.

The scheduled **Deepgram transcription** step uses Deepgram’s global language and diarization settings when the step starts. Changes apply to the next transcription, including automation on existing schedules. Whisper and GigaAM-v3 are available for transcription from a completed meeting.

The app saves the workflow plan when recording starts and runs its steps in order after the recording completes. A failure stops subsequent steps. A change to a provider connection can invalidate a pending step. See [data transfers and retention](deployment.md#data-transfers-and-retention) and [schedule automation internals](architecture.md#schedule-automation).

## Zoom account settings

Connecting a Zoom account is optional. Use a dedicated bot account if a meeting requires sign-in. Zoom and the host control admission for both guest and authenticated participants.

Open **Settings → Zoom account**, enter the bot account’s email and password, and click
**Connect**. The application attempts sign-in and confirms access to the account
profile before showing **Connected**. Connecting does not join or record a meeting.
After a successful sign-in, the server can save the submitted password with the verified session for automatic recovery. If Zoom rejects the password during interactive sign-in or you edit the credentials in the interactive browser, the app discards that attempt's submitted password. An unsuccessful interactive sign-in leaves any previously saved account data in place. Zoom and the host still control admission.

If Zoom requests a verification code, CAPTCHA, SSO, or another manual step, choose
**Continue in browser**. The interactive view shows the browser running on your
server, including when Docker runs on a remote VM. Click the image to focus a field
and type, or click a field and use **Replace field** or **Clear field**. The replacement control replaces its contents instead of appending. A separate browser on your own computer
cannot authorize the container. Closing this view leaves sign-in pending. Select **Cancel sign-in** to end it. Pending sign-in expires after fifteen minutes.

**Check connection** verifies the saved session without entering a meeting.
**Reconnect** starts a new sign-in. **Disconnect** removes the saved account.
When a password is saved, its field shows a mask: leave it unchanged to reconnect
with the server-stored password, or enter a new password. Changing the email requires
a password for that account. The saved password itself is never sent to the browser.
When the session expires, the recording worker can attempt automatic sign-in once per
recording run using the saved password. It allows up to one minute to submit the sign-in
form and another minute to confirm access to the profile. If Zoom requests a verification
code or CAPTCHA or rejects the credentials, reconnect in Settings. A failed automatic sign-in can mark
the session expired while retaining the saved password, so a later recording can try
the same password again. Accounts without a saved password require a manual reconnect
to save one.
Disconnecting or reconnecting does not change a recording already in progress.
With no connected account, the bot uses the original guest flow.

The password and verified session are encrypted in `data/settings/api-keys.json` using the
existing `data/secrets/master.key`. Preserve both through the `/data` volume and
back them up together. The session survives container restart/recreation when this
volume is retained, but Zoom controls its expiration and may require another sign-in.
The saved password is never returned through the settings API. Disconnect removes
the saved password and session. No VNC port or Chromium debugging port is exposed.
On a remote server, use HTTPS or the [SSH tunnel in the deployment guide](deployment.md#run-on-a-server) for application access.

Each meeting's **Bot name** is applied in pre-join when possible. The bot also
attempts in-meeting renaming if necessary. If Zoom prevents or cannot confirm the
change, the recording shows a warning that the account name may remain visible.
The global Zoom account name is never changed. Explicit bot prohibitions stop connection retries.

## Connection retries

Transient network/browser connection failures are retried within one meeting session, with four attempts maximum: immediately, then 10 seconds after the first failure, 10 seconds after the second, and 60 seconds after the third. Each failed browser is closed before the next attempt. **Stop recording** cancels connection and pending retries. Recording failures never trigger an automatic rejoin.

Authentication failures allow one automatic sign-in with saved credentials followed by an immediate connection retry within the four-attempt limit. Explicit browser bot prohibitions, host rejection, ended meetings, meeting passcode requirements, and admission waiting timeouts are not retried. New meeting cards show an expandable **Attempts: N/4** block with timestamps, outcomes, and detailed errors. Any failed attempt keeps this block red even after recovery. History is saved in `session.json`, with link passwords and bearer tokens redacted. Older sessions do not receive invented history. Restarting the application marks unfinished sessions as interrupted. Start a new recording to rejoin.

## Deepgram settings

Configure Deepgram for transcription and OpenAI or z.ai models for meeting summaries. This settings screenshot uses demonstration model preferences and contains no API keys.

![Integration settings for Deepgram transcription and OpenAI and z.ai summary models](images/integrations.png)

Open **Settings → Transcription models → Deepgram** to enter, show or hide, save, check or remove an API key. **Check connection** checks the entered key without saving it, or uses the saved key if the field is empty. Saving does not verify connectivity. The server checks [Deepgram authentication](https://developers.deepgram.com/guides/fundamentals/authenticating) with a 10-second timeout, without uploading recordings. This check covers authentication. Verify transcription permissions and balance in your provider account.

The app stores encrypted credentials in `data/settings/api-keys.json` using AES-256-GCM and keeps the key separately in `data/secrets/master.key`. Directories use permissions `0700`, files `0600`. Both survive Docker container recreation in the existing `/data` volume and are excluded from Git and the Docker build context. If using `ASSISTANT_DATA_DIR` (or `DATA_DIR` outside Docker), these paths are relative to that directory. Back up both files together and protect the backup because access to both allows decryption. A missing or damaged master key must be restored from backup. Saved API keys are never returned to the browser.

## AI provider settings

Open **Settings → AI models** to configure the separate **OpenAI** and **z.ai** cards. Both providers can retain a saved API key, model ID, and reasoning preference at the same time. **Save OpenAI settings** and **Save z.ai settings** save only that provider’s configuration and do not change which provider generates summaries. An empty key field preserves that provider’s saved key. **Remove key** affects only its own card and keeps model preferences. Select **Summary provider** and click **Apply provider** to switch between saved configurations. Switching applies to new summary jobs and preserves both configurations and unsaved card drafts.

The **z.ai model** dropdown always shows the full suggested list, including GLM-5, GLM-5.1, GLM-5.2, GLM-5.3 and GLM-5.3 Flash/FlashX, regardless of the currently saved model ID. The model ID field remains editable for custom IDs. Check model availability for your account and enter the exact API model ID if needed. Reasoning effort depends on the model and applies during summary generation. Choose **Model default** if unsure. GPT-5 supports Low, Medium and High. GLM-5.3 supports Low, High and Max. GLM-4.7 and GLM-5 through GLM-5.2 support Model default or High (thinking enabled). GPT-4.1 and unlisted models require Model default. Unsupported combinations are rejected before generation requests.

**Check connection** checks the entered key without saving it, or uses the saved key when the field is empty. The server requests the provider's model list with a 10-second timeout and sends no meeting content. Model capabilities, generation permissions and balances depend on the provider account. See the [OpenAI models API](https://developers.openai.com/api/reference/resources/models/methods/list) and [z.ai API and authentication](https://docs.z.ai/api-reference/introduction). The built-in z.ai adapter uses the general API endpoint.

AI keys and preferences use the same encrypted `data/settings/api-keys.json` storage and `data/secrets/master.key` as Deepgram. Existing Deepgram credentials remain compatible. Keys are never returned to the browser. [Back up both files together](deployment.md#deployment-boundary-and-backups).

Saving a provider or opening a meeting does not invoke a model. Use the **Summary** tab for manual generation or enable the **Generate summary** step in a schedule.

For a local text model or another OpenAI-compatible provider, add a profile under **Settings → OpenAI-compatible models** with the API base URL and model ID. For an endpoint with a `/v1/chat/completions` route, enter the URL ending in `/v1`. Supply a key if the endpoint requires one. Then select the saved profile as the summary provider. The endpoint must be reachable from the application and implement the required chat-completions behavior. Project Overview and Jira update drafts also require a model endpoint that can return the requested JSON response. Vision input is configured separately under the AI Screen Analysis plugin.

## Meeting transcripts

Click a meeting title or the free area of its card to open **Recording / Transcription / Summary**. The card's transcript status opens Transcription directly. Use your browser’s Back button or the meeting’s return link to go back to the list.

After recording completes, open **Transcription**, select a finalized audio file and provider, and review the current language and speaker settings. **Get transcription** starts the first job. **Transcribe again** uses the current provider settings for a replacement. With Deepgram selected, **Get transcription** uploads the selected audio to [Deepgram's pre-recorded API](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded), using Nova-3, smart formatting and utterances. Provider charges may apply. Viewing a meeting never uploads audio. One transcription can run at a time across the application, and processing continues if you close the page. Deepgram requires a saved API key.

Set language in **Settings → Transcription models**. Each provider has its own settings, which also apply when you transcribe again. A job that has already started keeps its original settings, and saved transcripts keep their original language and diarization metadata.

- **Deepgram** offers English, Russian, German, French, Spanish, Italian, Portuguese, Ukrainian and **Multilingual**. Multilingual uses Nova-3’s `language=multi` mode for audio with multiple spoken languages. Enable **Speaker diarization** to label speakers with anonymous numbers.
- **Whisper (local)** offers **Auto-detect** and explicit languages. With Auto-detect, whisper.cpp chooses a spoken language and transcribes the audio in that language. The transcript shows the detected language when the server reports it. For English-only models choose **English**. [Whisper setup](whisper.md)
- **GigaAM-v3 (local)** uses a Russian speech recognition model. Its **Transcription language** is fixed to Russian.

Whisper and Deepgram default to Russian until you save another choice. Deepgram speaker diarization is off by default.

The transcript contains timestamps and, with Deepgram diarization enabled, anonymous speaker numbers. Click a timestamp to seek and play the meeting audio. Results and job status persist in `transcription.json` alongside recording files. Failed retries keep the previous successful result. After a server restart the app marks an unfinished job as interrupted. Deepgram may already have processed and charged for the first request. Review that state before manually retrying. Meetings cannot be deleted while their transcription is processing. Inputs are limited to finalized nonempty audio files up to 2 GB, with a request timeout of 11 minutes.

## Meeting summaries

A usable, nonempty saved transcript is required. Click **Generate summary** on the **Summary** tab or include that step in **Schedule → Automation**. If the latest transcription failed or was interrupted and an earlier transcript is available, choose **Generate from previous transcript** on the **Summary** tab. Deleting the source audio prevents playback and retranscription of that file. You can still read the saved transcript and generate summaries from it.

The server sends transcript text, available speaker turns, instructions and applicable plugin context to the selected model. Blockers can be requested through custom instructions. A recording can retain a custom summary model from its schedule. Summary requests contain text. AI Screen Analysis sends images separately.

The default instructions request key points, decisions, action items, and open questions in the meeting’s primary language, without inventing owners, deadlines, or facts. Manual generation uses the latest linked schedule prompt. Scheduled automation uses the prompt selected at recording launch. Unlinked recordings use their recording snapshot or the default instructions. The Summary tab shows **Current instructions (prompt)** and **Instructions (prompt) for next generation** before submission. The saved result separately retains **Instructions (prompt) used for this summary**. For a linked recurring meeting, **Edit instructions (prompt)** opens the shared schedule prompt directly from the meeting page. The editor warns that **Save shared prompt** affects future summary generations for all recordings of that meeting type, including existing recordings. Cancel or Escape discards the draft. Empty text selects the default instructions. The limit is 8,000 characters. If someone changes the saved prompt while the editor is open, saving returns a conflict and keeps your draft. The saved model, reasoning preference, instructions, and transcript fingerprint identify the input used for each result. Editing provider settings or schedules does not modify a running job or a saved result.

Short transcripts use one request. Longer transcripts are split into ordered parts, summarized into notes, then merged, recursively if necessary. Source requests cover the full transcript. Review decisions and commitments against the transcript because summaries can omit or misinterpret details. Multi-step generation costs additional requests and takes longer. The context budget reserves space for instructions, message framing, output and reasoning, plus a safety margin. UTF-8 byte counts provide a conservative token bound, which may cause splitting earlier than necessary. Explicit policies cover GPT-4.1, GPT-5, GLM-4.7, GLM-5, GLM-5.1, GLM-5.2 and GLM-5.3 families. Other IDs use a conservative 16,384-token context and 4,096-token output budget, displayed on the saved result. Smaller-context unlisted models may still reject a request.

One summary can run at a time across the application. Processing continues after you leave the page. **Copy summary** copies the original Markdown. **Download Markdown** downloads the saved text. If a summary already exists, confirm the new generation when you choose **Generate again** or **Generate from previous transcript**. Manual generation uses the selected transcript, saved AI settings and the latest instructions from the linked schedule (or the recording/default fallback for unlinked recordings). Failed regeneration preserves the previous successful summary. A notice identifies results based on an earlier transcript or earlier instructions. Transcription and deletion of the same meeting are blocked during generation.

State and results are saved atomically in `summary.json` alongside the recording files. After a server restart the app marks unfinished jobs as interrupted. Retry manually after checking the previous attempt. The provider may already have processed and charged for pending requests, even when a job fails. Limits include 8 MiB of source text including speaker turns, at most 64 provider requests per job, 11 minutes per request, and 2 MiB per provider response. Empty, refused, malformed, or output-limited responses fail explicitly and leave the last successful result available. If notes cannot be reduced to fit, select another model and generate again.

## Built-in plugins

Open **Settings → Plugins** and enable **Transcript Statistics**. A **Statistics** tab appears on meeting pages with word and segment counts, recognized anonymous-speaker count, recognized segment range, language, STT provider and model. Missing data is shown as Unavailable. The segment range covers recognized speech segments, and speaker IDs are anonymous.

Enable/disable changes take effect without restarting the container. State survives restarts in `data/settings/plugins.json`. Plugins start disabled on a fresh install. Disabling hides its UI and blocks functional endpoints, while preserving settings and data. Plugin browser code loads only when an active plugin tab opens. All plugin code ships in this repository. Providers and model settings remain available regardless of plugin state.

Built-in plugins also provide Screen OCR, AI Screen Analysis, Jira Cloud and Outgoing Webhooks. See [Plugin development](plugin-development.md) for configuration, permissions and examples.

LLM-based AI Screen Analysis is the primary direction for image analysis. Classic Screen OCR (Tesseract/Python) is in maintenance-only mode. Existing workflows and saved reports remain supported. [Screen OCR setup](../src/plugins/screen-ocr/README.md)

### Add screen and Jira context

1. Record using **Screenshots every 15 seconds**. Enable **AI Screen Analysis**, select an image-capable model and use **Extract Jira issue keys** on the meeting. Review the destination and request preview.
2. Enable and configure **Jira Cloud**. Open the meeting’s **Jira** tab, review the sources and Jira site, then select **Fetch issues**. Linking a local project to a Jira project also lets the parser recognize shortened mentions such as “task 214.”
3. Open **Summary**, review the additional sources and generate notes. The summary can use fetched issue details and screen timing when available. Jira supplies issue metadata, while the transcript supplies evidence of discussion and decisions.
4. Open **Prepare Jira updates**, immediately after **Summary**, to review the saved Jira additions and the destination for each task. Use **Send to Jira** for one draft or **Send all to Jira** for the selected source. Each draft is written to an empty **Meeting Assistant Comment** field on its issue. The tab shows the result for each issue.

Screenshot timing can help relate issue visibility to spoken discussion. A visible issue may never have been discussed, and a valid Jira key may still be a misread reference. The app preserves source provenance and can flag omitted context. Use the transcript and Jira details to check the notes. See [Jira Cloud setup](plugin-development.md#jira-cloud) and [AI image request limits](plugin-development.md#request-preview-limits-and-outcomes).

If screen analysis is unfinished, choose **Save partial timeline for summary** in **AI Screen Analysis**. Review the saved coverage and intervals, then follow **Review and generate summary**. The Summary tab lists the partial timeline as a source before you generate notes.

For a meeting with screenshots and AI Screen Analysis enabled, manual summary generation requires a saved full or partial screen report with at least one Jira issue key. Select **Skip AI Screen Analysis** on that meeting if you want to proceed without waiting for keys. The choice is saved for that meeting. Scheduled workflows follow their configured steps.
