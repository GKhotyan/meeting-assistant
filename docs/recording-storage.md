# Recording storage and recovery

New meeting folders and capture workspaces use mode `0700`. Recording media, chunks, temporary files, diagnostics, logs and JSON results use mode `0600`. The app and worker use umask `077`. FFmpeg writes finalization output and video into private files that the app creates before launching it. These defaults apply to new files and directories. Existing recording paths and Docker bind mounts keep working without an archive-wide permission or ownership change. See [volume configuration](shared-storage.md).

## Free space

The recording dialog shows available space and the amount needed to start. Manual and scheduled starts check the recordings filesystem before creating a meeting or launching the worker. After Zoom admission the worker checks the actual meeting directory, where audio, recovery chunks and both temporary finalization files are written.

| Environment variable | Default | Purpose |
| --- | ---: | --- |
| `RECORDING_MIN_FREE_MIB` | 256 | Additional free space required at launch and kept during capture |
| `RECORDING_FINALIZATION_RESERVE_MIB` | 16 | Additional free space for remux and filesystem overhead |

Use positive whole numbers of MiB in Compose's `.env` or the server process environment. The default start threshold is 272 MiB. During capture, the worker measures free space every five seconds and adds twice the bytes in saved chunks to the start threshold. The two copies budget for the concatenated stream and FFmpeg's remuxed output. The check uses `statfs` and an in-memory byte counter. Space consumed by video and screenshots is reflected in the same filesystem's available bytes.

If available space drops below the capture threshold or capacity becomes unreadable, the worker follows its normal stop path and reports the reason on the meeting. It stops additional capture writes and attempts to finalize the saved audio. The final check requires twice the bytes in saved chunks plus the configured finalization reserve. A persistent capacity error, or too little space for that final step, leaves the chunks in place. Sudden writes by other processes, quotas, inode exhaustion and storage failures can still interrupt the operation. The checks measure available blocks without reserving them.

## Disk usage

In **Settings → Storage**, select **Check disk usage** for the filesystem's total and available bytes and the sizes of final audio, recovery chunks, video, screenshots with capture sidecars, saved transcripts and summaries, meeting plugin results and temporary files. If the recordings and application data are on different filesystems, the snapshot shows both capacities. File counts cover the indexed archive and its built-in plugin results. The temporary total covers working files in meeting folders, plugin storage, the application root and settings. Short-lived process workspaces elsewhere, backups, logs, settings and unrelated files may account for additional filesystem usage. Totals use logical file lengths and can change during measurement. Select **Refresh disk usage** to take another snapshot. The meeting's **Recording** tab provides a separate per-meeting snapshot.

## Recovery retention

Completed, numbered `audio-parts/` chunks contain the encoded stream in order. A truncated chunk can remain as a `.partial` file. Finalization concatenates the complete sequence and publishes `audio.webm` after a successful FFmpeg remux. It removes its concatenated stream after publication and records the meeting, final file identity and source chunk identities for later verification. Failed or interrupted writes keep their recovery inputs and any unfinished working files.

Under **Settings → Storage → Recovery chunks**, use **Preview recovery cleanup** to review the file count and potentially reclaimable bytes. Confirmation uses a one-time preview valid for ten minutes. Assistant checks that the meeting completed and is idle, the persisted manifest and new finalization record agree, and the final audio and listed chunks still belong to that attempt. It decodes the final audio through FFmpeg and rechecks file identities and meeting state immediately before deletion. If a check fails, the chunks are kept. Older meetings without finalization evidence, failed or interrupted recordings and meetings with missing, damaged or replaced audio retain their recovery material. Restoring to a filesystem with different file identities can also make a recording ineligible.

Before removing any chunk, Assistant saves protection for that final audio. Regular manual and daily media cleanup keep this file even when transcript protection is disabled or the saved transcript is usable. If media cleanup removes the final audio first, recovery cleanup keeps the chunks. Recovery cleanup is manual only. **Delete recording** remains the explicit operation that removes the meeting and its recovery material.

To recover interrupted audio, work on a copy of the folder and retain the original sources until you have verified that the restored audio plays through the expected end and that you have a separate usable copy. Missing chunks can limit recovery.
