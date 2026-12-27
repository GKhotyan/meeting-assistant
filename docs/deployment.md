# Deploy and operate Meeting Assistant

For a first recording on your own machine, see the [quick start](../README.md#quick-start).

## Run on a server

For a new installation, copy `.env.example` to `.env` and edit it before starting Compose. Keep an existing configuration when upgrading.

- **Local** — Compose publishes `127.0.0.1:8088` by default. `ACCESS_MODE=local` allows loopback only. An empty `APP_PASSWORD` leaves local access open.
- **Private network** — set `BIND_ADDRESS` to the host IP (for example `192.168.1.20`), `ACCESS_MODE=server` and a strong, non-blank `APP_PASSWORD`. Restrict access to trusted upstreams and protect traffic with HTTPS or a tunnel.
- **HTTPS reverse proxy** — use server mode and a password, keep loopback for a same-host proxy and set `PUBLIC_ORIGIN=https://meet.example.org` to the exact browser origin, including any nonstandard port. The proxy terminates TLS and forwards to `http://127.0.0.1:8088`. The origin controls write checks and cannot enable TLS.

Only `local` and `server` are valid. A remote origin also requires server mode. Basic Auth uses `assistant`. Protect `.env` and the container environment where `APP_PASSWORD` is supplied. All clients with access share full control over recordings, settings and paid operations. The health endpoint is public.

Compose passes the host publication IP separately from the container listener `HOST=0.0.0.0`. With `docker run`, pass the host IP from `-p` as `BIND_ADDRESS`. For loopback, use `-p 127.0.0.1:8088:8088 -e BIND_ADDRESS=127.0.0.1`. When running Node directly, leave `BIND_ADDRESS` unset so the app checks `HOST` (default `127.0.0.1`). The process cannot inspect custom Docker mappings, network peers or forwarding rules. Keep the container network private and verify any overrides. See the [complete docker run example](shared-storage.md#without-compose).

For an SSH tunnel, keep loopback on the server and use server mode with a password.

```sh
ssh -L 8088:127.0.0.1:8088 your-server
```

Open [localhost:8088](http://localhost:8088) on your computer. Download recordings from the web interface or copy them from the server over SSH.

### Deployment boundary and backups

Run one instance for one trusted operator. Use a dedicated host or VM for production. The supplied Docker image runs as root inside the container and disables the Chromium sandbox. The recording worker is a separate process with a filtered environment, but the server and capture processes run under the same UID and share access to the mounted archive. Process separation and environment filtering provide limited isolation at that UID.

Mount only dedicated application data at `/data` and the recordings directory at `/data/recordings` as in Compose. The recordings directory can live under the data root on the host. Keep both paths private and stable. Avoid mounting the Docker socket, host home directories, or unrelated filesystems. Use a single local owner and let the server lock both roots before recovery. Advisory locks coordinate cooperating writers on the same host and Docker engine. [Storage ownership and supported mounts](shared-storage.md#exclusive-ownership).

For a consistent backup, stop the app and wait for its recording processes to exit. Copy both roots, including the actual recordings mount, all sidecars and plugin state, and the matching `settings/api-keys.json` and `secrets/master.key`. Preserve the layout, ownership and permissions, and protect the backup as sensitive data. Verify the copy before restoring it with a single instance. [Backup and restore procedure](shared-storage.md#moving-or-restoring-a-deployment).

## Local storage and shutdown

The default archive is `./data/recordings/`. On a server, set `RECORDINGS_DIR` and `ASSISTANT_DATA_DIR` to absolute host paths for recordings and application state. New meeting directories use mode `0700` and new media and results use `0600`. Compose retains the project and local image name `engineering-assistant` for existing deployments. [Configure recording volumes](shared-storage.md).

Run one server with local storage. It locks both directories before recovery, including a separately mounted recordings volume. Damaged shared settings or schedules can put the archive in read-only mode with recovery instructions. The configured access controls still apply. Stop all writers before moving data or restoring a backup.

Jira Analytics keeps issue summaries, fields and status histories under the application data root in `plugins/jira-analytics/`. Protect these files and backups as sensitive Jira data. One JSON snapshot per local project, Jira connection and Jira project is limited to 64 MiB. A refresh requires room for the previous snapshot, its temporary replacement and the recording space reserve. Binding, preferences and access checks use separate records. The API token remains in the encrypted Jira credential store. After a restart the app uses saved data and access state without resuming requests. A manual refresh can replace a damaged snapshot while retaining preferences.

The trusted operator can view cached issues with the last verified Jira access. Revocation on Jira may remain undetected until an explicit refresh. Refresh before relying on current permissions and restrict access to the local data root. [Jira Analytics setup and interpretation](user-guide.md#jira-analytics).

Stop the application gracefully with:

```sh
docker compose stop
```

Keep the 60-second Compose stop period so the worker can finalize recordings. Requests already in flight have up to 45 seconds to finish and save results. Longer workflows can stop between requests. Check provider charges and any unconfirmed webhook delivery before manually retrying. [Shutdown behavior and limits](architecture.md#graceful-shutdown).

## Data transfers and retention

**Schedule → Automation** and **Settings → Storage** automatic cleanup are both off by default. Automation uses the schedule, model choices and instructions from recording launch. The server saves the plan in `automation.json` when recording starts. After the recording completes, steps run in order even with the browser closed. A failure stops the workflow. Changing a connection can stop a pending step. Before removing a compatible profile, change the dependent schedules or image model listed in Settings.

Open **Automation history** on a meeting to check the plan, step outcomes and timing. After a restart, **Not started** means no step started, while **Interrupted** means a workflow stopped before its final outcome was saved. Check the saved results and the provider or webhook receiver before retrying manually. A request may have reached its destination. The server never replays the workflow. Older meetings show only recorded history.

| Action | Data sent | Recipient | Trigger | Stored locally |
| --- | --- | --- | --- | --- |
| Zoom sign-in and recording | Account credentials or session, join details and display name as applicable | Zoom | Connect, session check or recovery, manual or scheduled join | Encrypted account, session metadata and recording files |
| Transcription | Finalized audio and options | Deepgram or configured Whisper / GigaAM-v3 server | Manual for all supported providers, also scheduled for Deepgram | `transcription.json` |
| Screen OCR | Screenshots processed on host | Local OCR engine | Manual or workflow | OCR report and timeline |
| AI Screen Analysis | Top 30% of each selected screenshot, including visible text | Selected image model endpoint | Manual or workflow | Frame checkpoints and issue detections |
| Jira reads | Issue or project keys, account email and token | Configured Jira Cloud site | Fetch issues, project actions, scheduled OCR lookup or legacy list recovery | Issue snapshots and project links |
| Jira Analytics | Project and issue identifiers, date and status criteria, account email and token | Configured Jira Cloud site | Explicit project discovery and full manual load or Refresh | Local analytics snapshot, binding, preferences and access state |
| Summary | Transcript, prompt, optional screen timelines and Jira details | OpenAI, z.ai or compatible endpoint | Manual or workflow | `summary.json` with provenance |
| Project Overview | Question, meeting IDs and saved summaries | Selected text model | Submit question | Project answer history |
| Jira Issue Updates | Summary inputs, including cached issue keys, titles, statuses and descriptions | Summary model endpoint | Part of the final summary request. Historical summaries also support a separate manual **Prepare updates** action | Local drafts with supporting quotes |
| Jira draft publishing | Reviewed draft text and issue identifier | Meeting Assistant Comment on the configured Jira Cloud issue | Select **Send to Jira** | Draft text in the previously empty field |
| Webhook | Mapped fields and API token. Defaults include meeting key, summary and model | Configured n8n URL | **Send to n8n** or workflow | Saved summary and delivery tracking |

**AI Screen Analysis** shows the maximum network requests before launch and counts retries separately from reused results. Its plugin settings control the per-operation limit and retry policy. Checkpoints let you explicitly continue unfinished analysis. [Request limits and outcomes](plugin-development.md#request-preview-limits-and-outcomes).

Opening **Jira** can refetch a missing issue list for an older workflow that completed the Jira step. **Prepare Jira updates** creates local drafts for review. After a timeout or lost response, the app cannot guarantee a single external effect. Check the recipient before confirming **Send again** because a previous webhook POST may already have started the workflow.

Use **Settings → Storage → Check disk usage** to see filesystem capacity and available space, plus file sizes for final audio, recovery chunks, video, screenshots, transcripts, summaries, plugin results and temporary files. Manual and daily media cleanup apply age and media rules. Monitor available disk space because cleanup uses those rules and has no disk quota. Transcript protection is on by default and keeps audio until a matching usable transcript is saved. Turning it off can make final audio eligible for cleanup even without a transcript. Ordinary cleanup always keeps recovery chunks and audio protected by verified recovery cleanup. Meeting metadata and processing results remain available.

**Preview recovery cleanup** lists potentially redundant chunks and their sizes. After you confirm, Meeting Assistant verifies the completed meeting and decodes its final audio before deleting chunks. A final audio file kept in place of its chunks is protected from later media cleanup. Interrupted, failed and older recordings without proof of successful finalization keep their chunks.

Recording requires 272 MiB of free space by default. Set `RECORDING_MIN_FREE_MIB` (256) and `RECORDING_FINALIZATION_RESERVE_MIB` (16) to adjust the budget. The worker checks every five seconds and starts normal stop and finalization when space drops below the current budget or the filesystem check fails. Copies held by recipients and backups have their own retention. [Recording storage and recovery](recording-storage.md).
