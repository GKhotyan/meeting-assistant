# Meeting Assistant

**Meeting Assistant is an open-source, self-hosted AI meeting assistant for automated Zoom recording, meeting transcription, and AI meeting notes.** Add shared-screen timestamps and Jira Cloud context when decisions depend on what was on screen.

*Simple by default, powerful through plugins.*

[![CI](https://github.com/GKhotyan/meeting-assistant/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/GKhotyan/meeting-assistant/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Providers and integrations](#providers-and-integrations) · [Documentation](#documentation)

## Why Meeting Assistant?

Record a call and replay the audio from a transcript timestamp. Generate notes with decisions, action items, and open questions, then download them as Markdown. For recurring meetings, schedule the Zoom bot to join automatically and choose which steps run after recording.

Engineering teams can bring additional evidence into the same workflow. Optional plugins detect Jira issue keys in saved screenshots or transcripts, fetch issue details, and add context to the summary. Group meetings by project and ask questions across saved summaries, with links back to the source meetings.

## See Meeting Assistant in action — 1 min

Connect Deepgram and OpenAI, let the bot join a meeting,
and get a full transcript and structured AI summary.
No plugins required.

https://github.com/user-attachments/assets/816f861a-6f3f-4468-be18-f0f6e3ef07d8

## Quick start

Install Git and either Docker Desktop or Docker Engine with the Docker Compose plugin. For a fresh local installation, run:

```sh
git clone https://github.com/GKhotyan/meeting-assistant.git
cd meeting-assistant
cp .env.example .env
docker compose up --build -d
```

Open [localhost:8088](http://localhost:8088). The defaults in [`.env.example`](.env.example) bind the web interface to loopback. Keep your existing `.env` when upgrading.

1. Select **Record a meeting** and paste a Zoom meeting link. Choose **Audio only** for a first recording or **Screenshots every 15 seconds** to capture input for AI Screen Analysis.
2. Select **Join and record**. Admit the bot from the waiting room if required. Select **Stop recording** to finalize the files and leave Zoom. Docker and the host must stay running during the recording.
3. For a transcript, open **Settings → Transcription models**. Save a Deepgram API key or connect a local Whisper or GigaAM-v3 server. Set **Transcription language** in the Deepgram or Whisper card. For English audio, choose **English** or use **Auto-detect** with multilingual Whisper. In the completed meeting’s **Transcription** tab, choose the provider and audio file, then select **Get transcription**. [Whisper setup](docs/whisper.md) · [GigaAM-v3 setup](docs/gigaam.md)
4. For AI notes, configure and apply a text model under **Settings → AI models**. Open the meeting’s **Summary** tab, review the destination and inputs, then select **Generate summary**.

Recording, playback, schedules, and project organization require **no AI API keys**. Guest recording also requires no Zoom account when the meeting permits guests. Cloud transcription and cloud language models require credentials for the selected provider. With multilingual Whisper or Russian-language GigaAM-v3, you can keep AI processing on your own infrastructure with a local speech-to-text server and a reachable local OpenAI-compatible text model. These model servers are configured separately, and recording still connects to Zoom.

## Features

| Capability | What you get |
| --- | --- |
| Zoom meeting recording | A browser-based bot for one-off and recurring meetings. Save separate audio, optionally with full video or timestamped screenshots. A connected Zoom bot account is optional. |
| Batch transcription | Transcribe completed audio with Deepgram Nova-3, Whisper, or GigaAM-v3. Click transcript timestamps to replay audio. Deepgram supports optional speaker diarization with anonymous speaker numbers. |
| AI meeting notes | Generate a summary from a saved transcript using default or custom instructions. The default asks for key points, decisions, action items, and open questions. Custom prompts can ask for blockers or a specific format. |
| AI Screen Analysis and Jira Cloud plugins | Detect visible Jira issue keys in saved screenshots. The summary model can use screen timing and timed transcript excerpts to interpret references. Fetch Jira details to add context from screenshots or transcript mentions. |
| Projects and cross-meeting questions | Organize one-off and recurring meetings in projects. Ask questions over a selected period’s saved summaries. Overview saves answers with source meeting links and reports how many meetings supplied usable summaries. |
| Scheduled processing and webhooks | Run selected steps after a scheduled recording finishes, including Deepgram transcription using its global language and diarization settings, summary generation and enabled plugin steps. Send saved summaries to an external n8n workflow through the Outgoing Webhooks plugin. |

The recorder handles **one Zoom meeting at a time**. Zoom and meeting hosts control admission. Transcription runs after recording, and recurring schedules are configured in the app. Project Overview uses saved summaries within the selected period and model budget. A document-ingestion, vector-search, or RAG knowledge base is outside the current feature set.

## How it works

```mermaid
flowchart LR
    Zoom["Manual or scheduled Zoom recording"] --> Audio["Saved audio"] --> Transcript["Batch transcript"]
    Zoom --> Screen["Optional timestamped screenshots"]
    Screen --> Vision["AI Screen Analysis plugin"]
    Vision --> Context["Detected issue keys and screen timing"]
    Context --> Jira["Jira Cloud plugin fetches issue details"]
    Transcript -->|"Issue references"| Jira
    Transcript --> Notes["AI summary"]
    Context -->|"Optional context"| Notes
    Jira -->|"Optional cached issue details"| Notes
    Notes --> Project["Project Overview with source meetings"]
    Notes --> Webhook["Optional webhook to n8n"]
```

A transcript records **what was said**. A summary condenses the transcript into **what the team discussed and decided**. With plugins enabled, the summary can also use issue visibility intervals and cached Jira titles, statuses, and descriptions. The text model receives these as supplemental sources. Visibility helps place an issue in time, while the conversation determines what was discussed or agreed. Review detected keys before fetching issues and check important conclusions against the transcript and Jira.

## Screenshots

![Excerpt from the Meeting Assistant Summary tab showing decisions, action items, open questions, and a Markdown download for a fictional pilot review](docs/images/meeting-summary.png)

*Saved notes in the Summary tab with synthetic meeting data.*

## Use cases

| Meeting | Workflow | Useful output |
| --- | --- | --- |
| Research interview or team sync | Record audio, transcribe the completed meeting, and generate notes. | A timestamped transcript and shareable decisions and follow-ups. |
| Daily standup | Schedule the Zoom bot and request blockers and next steps in the summary prompt. | Consistent standup notes and a project history of what changed. |
| Backlog refinement | Capture screenshots, detect Jira references, review and fetch issue details, then generate a summary. | Decisions and open questions associated with specific issues. |
| Weekly project review | Open **Overview**, select a period and ask which decisions are settled or what is still blocked. | A saved answer with links to the meetings it cites. |

**Illustrative backlog example with fictional data.** At 12:45 in the transcript, the team agrees to “keep this out of the pilot until the staging quota is confirmed.” A nearby screenshot shows `DEMO-214`. After you review the detected key and fetch the issue, Jira supplies the title “Enable PDF exports.” A context-aware note could read **Defer PDF exports (DEMO-214) until the staging quota is confirmed.** The screenshot helps identify “this,” Jira supplies the title, and the transcript supplies the decision.

[See Project Overview with a synthetic question, saved answer and source links](docs/user-guide.md#ask-questions-across-meetings).

## Providers and integrations

| Provider or integration | Purpose | Deployment and requirements |
| --- | --- | --- |
| Zoom | Meeting capture | Built-in browser integration. Requires access to the Zoom meeting. An account is optional for guest-accessible meetings. |
| Deepgram Nova-3 | Batch speech-to-text, language selection, timestamps, optional diarization | Built-in cloud adapter. Requires a Deepgram API key. |
| Whisper via whisper.cpp | Multilingual batch speech-to-text with language selection, auto-detection and timestamps | Built-in adapter for a separately run [whisper.cpp server](docs/whisper.md). |
| GigaAM-v3 via gigastt | Russian batch speech-to-text with timestamps | Built-in adapter for a separately run [gigastt server](docs/gigaam.md). |
| OpenAI and z.ai | AI summaries, project answers, Jira draft generation, and image analysis with eligible models | Built-in cloud adapters. Require provider keys and model access. AI Screen Analysis uses a separately selected image model, such as OpenAI GPT-4.1 or z.ai GLM-4.6V-Flash. |
| OpenAI-compatible endpoint | Local or hosted text and vision models | Built-in configurable adapter. Requires a reachable chat-completions endpoint and model. Image analysis requires actual image input support. Supply a key if the endpoint requires one. |
| Jira Cloud | Issue lookups, project linking, context enrichment and reviewed updates to Meeting Assistant Comment | Optional built-in plugin. Requires a Jira Cloud site, account email and token. Publishing requires edit access to an empty Meeting Assistant Comment field. |
| n8n | Route saved summaries into external workflows | Optional built-in Outgoing Webhooks plugin with an n8n profile. Requires a separately configured webhook URL and token. |
| Host filesystem | Recordings, transcripts, summaries and application state | Built-in file storage. Default archive is `./data/recordings/`. No separate database service is required. |

The current **AI Screen Analysis** scenario extracts Jira issue keys from the top portion of timestamped screenshots. Vision runs separately from text summarization. [Classic Screen OCR](src/plugins/screen-ocr/README.md) remains available through the optional OCR image and is in maintenance mode.

## Privacy and deployment

The app writes recordings, `transcription.json`, `summary.json`, and plugin results to the host filesystem. Zoom receives join and account details as applicable. A configured speech-to-text endpoint receives audio, and text or vision endpoints receive the content needed for the selected operation. Jira receives issue or project identifiers on lookups. A webhook receives the summary fields selected in its mapping.

### Run on a server

The default Compose setup serves one trusted operator on loopback. Anyone with application access shares control over the archive, settings, and external operations. For remote access, configure server mode and Basic Auth with HTTPS or an SSH tunnel. The supplied container runs as root and Chromium’s sandbox is disabled. See the [deployment guide](docs/deployment.md) for host isolation, credentials, backups and the full [data-transfer table](docs/deployment.md#data-transfers-and-retention).

## Extensibility

Enable optional features in **Settings → Plugins**. The built-in plugins ship with the application and start disabled on a fresh install. For example, **Transcript Statistics** adds counts and timing information to meeting pages without calling an external service.

Developers can add meeting tabs, settings, event handlers, summary context and scheduled steps through the typed Plugin SDK. Plugins are registered and built with the application. Start with the [Transcript Statistics walkthrough](docs/plugin-development.md#transcript-statistics-walkthrough).

## Documentation

| I want to… | Read |
| --- | --- |
| Record, transcribe and organize meetings | [User guide](docs/user-guide.md) |
| Deploy on a server or understand data transfers | [Deployment](docs/deployment.md) |
| Configure Jira or n8n | [Jira Cloud](docs/plugin-development.md#jira-cloud) · [Outgoing Webhooks](docs/plugin-development.md#outgoing-webhooks) |
| Set up local speech recognition | [Whisper](docs/whisper.md) · [GigaAM-v3](docs/gigaam.md) |
| Understand or extend the application | [Architecture](docs/architecture.md) · [Plugin SDK](docs/plugin-development.md) · [Provider development](docs/provider-development.md) |
| Run project checks or understand recording recovery | [Local development](CONTRIBUTING.md#local-development) · [Recording recovery](docs/recording-storage.md) |
| Read in Russian | [README.ru.md](README.ru.md) |

## Contributing

Use [GitHub Issues](https://github.com/GKhotyan/meeting-assistant/issues) to report bugs or suggest workflows. See [Contributing](CONTRIBUTING.md) to set up a development environment, run checks, and submit a focused pull request.

If Meeting Assistant is useful to you, consider [starring the repository](https://github.com/GKhotyan/meeting-assistant) to help others discover it.

## License

[Apache License 2.0](LICENSE). See [Third-party notices](THIRD_PARTY_NOTICES.md) for Vexa attribution and other upstream components.
