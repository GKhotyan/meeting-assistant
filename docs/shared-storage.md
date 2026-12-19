# Recording volume paths

Meeting Assistant uses these host paths with Docker Compose.

| Variable | Default | Container path | Contents |
| --- | --- | --- | --- |
| `ASSISTANT_DATA_DIR` | `./data` | `/data` | Settings, schedules and application state |
| `RECORDINGS_DIR` | `./data/recordings` | `/data/recordings` | Meeting folders, media and saved meeting results |

On a server, set both variables in `.env` to absolute host paths and create the directories with access for the Assistant container. Point `RECORDINGS_DIR` directly to the directory containing the meeting folders. The container uses `DATA_DIR=/data`.

## Exclusive ownership

Run one Meeting Assistant instance per data directory and per recordings directory. Keep both paths stable for the entire process lifetime. The server takes an exclusive, nonblocking directory lock on each existing root before reading shared configuration or starting recovery. A new installation creates the data directory first. If the recordings directory is missing, a healthy startup creates and locks it while holding the data lock. Diagnostic startup leaves a missing recordings directory absent.

The server uses Python 3 with the standard Unix `fcntl` module to apply `flock` to an inherited descriptor. An independent open must observe contention after the helper exits. The server refuses to start if a lock is busy, the helper is unavailable, the volume type is unsupported or the probe fails. The application image includes Python. Native installations need `python3` on a trusted PATH. [Linux flock semantics](https://man7.org/linux/man-pages/man2/flock.2.html).

The server holds both descriptors through shutdown. The worker and its audio and video FFmpeg processes inherit them. The kernel releases ownership when the final copy closes. A crash can leave a writer alive. Wait for it to finish or stop the remaining processes under operator supervision before restarting. A PID, container namespace, port number or elapsed time never authorizes takeover. There is no lock file to remove.

### Supported deployment boundary

Use local APFS on macOS, or local ext4, XFS, Btrfs, tmpfs or overlay storage on Linux. Use persistent mounts for real data. Local Docker volumes and bind mounts must expose the same directory identity and locking domain to all contenders. Docker Desktop mounts using virtiofs or gRPC FUSE are accepted when the contention probe succeeds. Keep all access on one host and one Docker engine. Check actual mount behavior on disposable data before deployment.

NFS, SMB, remote volume plugins, synchronized replicas, independent VMs and mixed native and Docker Desktop writers are unsupported. A mount type or a local contention probe cannot prove cross-host exclusion or identify every remote backing store. Advisory locks require cooperating programs. Older builds, custom launchers that instantiate services directly, external editors, mount changes and nested or partially overlapping data trees can bypass them. Keep the two entire roots together and avoid sharing only subdirectories such as `settings` or individual meeting folders. Meeting Assistant manages its own archive. The server ignores the legacy `STORAGE_ANALYZER_ORIGIN` variable.

## Read-only recovery

If `settings.json` or `schedules.json` fails a read, UTF-8, JSON or structure check, the server retains ownership and opens a read-only archive. The usual authentication and browser protections apply. The authenticated meeting list reports `readOnly` with the affected file and recovery instructions. The public health endpoint reports availability only. The UI provides meeting files, transcripts and saved summaries. Writes return HTTP 503 after normal request checks. Scheduled jobs, plugins, cleanup and provider operations stay inactive. Interrupted states are displayed in memory and cleanup journals stay on disk.

1. Save any needed material, stop the server and wait for all recording processes to exit.
2. Keep the damaged files for investigation in a private backup. Check permissions and restore the affected JSON from a verified copy. Inspect enabled rules, their next run times and cleanup settings before resuming.
3. Restart a single instance. Confirm the warning clears and verify recordings, schedules and settings. Normal recovery now runs. Existing encrypted keys can stay in place throughout this procedure.

## Moving or restoring a deployment

1. Stop new work, finish recording and let processing drain. Stop the old service with its normal shutdown timeout. Disable automatic restart on the old host and confirm that all writers have exited.
2. Take a consistent offline backup of both roots. Preserve ownership, access modes, filenames, hidden files, sidecars and directory layout. Include `settings/api-keys.json` and its matching `secrets/master.key`. Protect the backup as sensitive data.
3. Copy into empty destinations. When the recordings mount is separate, copy its actual contents separately. Verify file counts and checksums against the offline snapshot. Keep the original offline until verification succeeds.
4. Configure both paths on the destination. Check access mode, credentials for the HTTP server, volume support, space and pending schedules. Start one instance and verify private access, historical media, transcripts, summaries and settings. Stop that instance before any rollback.

See [recording storage and recovery](recording-storage.md) for private defaults, capacity and cleanup.

## Without Compose

```sh
docker run -d --name meeting-assistant \
  --restart unless-stopped --shm-size=1g --stop-timeout=60 \
  -p 127.0.0.1:8088:8088 \
  -e BIND_ADDRESS=127.0.0.1 \
  --mount type=bind,src=/srv/meeting-assistant,dst=/data \
  --mount type=bind,src=/srv/meeting-recordings,dst=/data/recordings \
  engineering-assistant:local
```

Create the source directories before launch. Set `BIND_ADDRESS` to the host IP used in `-p`. Supply the server access variables described in the [deployment guide](deployment.md#run-on-a-server) when publishing beyond loopback.
