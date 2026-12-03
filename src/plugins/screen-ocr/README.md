# Screen OCR

Screen OCR shows recognition scenarios for meetings with saved screenshots. **Jira issue timeline** uses a local OCR engine to identify Jira keys and group their appearances into intervals. Open the **OCR** tab and select **Run analysis**. The report marks estimated interval ends and uses the first screenshot as its time reference.

## Enable the OCR engine

The standard image can display saved results and shows a setup link when the engine is unavailable. The optional image includes Python, Pillow and Tesseract with English and Russian OCR data.

From the existing installation directory, wait for recordings to finish, then run:

```sh
docker compose -f compose.yaml -f compose.ocr.yaml build app
docker compose -f compose.yaml -f compose.ocr.yaml up -d --no-build app
```

Use the same Compose project, environment file, and `ASSISTANT_DATA_DIR` and `RECORDINGS_DIR` values. The override replaces the application image while keeping the existing mounts, port and meeting storage. To revert, use `docker compose up -d --no-build app` with the standard image available locally.

Only one Jira analysis runs at a time. Disabling Screen OCR stops its analysis. Restarting the process also interrupts it, and jobs start again only on request. The last successful report is kept in the plugin's scoped storage when another run fails or is interrupted.

## Add a scenario

1. Create `scenarios/<scenario-id>/metadata.ts` with a stable ID, title, description and availability from the internal [metadata contract](scenarios/contract.ts). Use `not-available` for a scenario awaiting implementation.
2. Append its metadata to the [registry](scenarios/registry.ts). The picker builds its options from that list.
3. Keep the server handler and any scenario-specific result renderer in the same scenario directory. Register its routes in [backend.ts](backend.ts) and its renderer in [frontend/index.js](frontend/index.js).

## Verify Jira recognition

The Python recognizer and interval logic come from Meeting Analyzer at revision `9fb350a`. With Pillow 12.0.0 and Tesseract available, run the migrated regressions and parity check from the repository root:

```sh
PYTHONPATH="$PWD/src/plugins/screen-ocr/scenarios/jira-issue-timeline:$PWD/tests/screen-ocr" \
JIRA_OCR_FIXTURES="$PWD/../meeting-analyzer/tests/fixtures/jira" \
MEETING_ANALYZER_SOURCE="$PWD/../meeting-analyzer" \
python3 -B -m unittest discover -s tests/screen-ocr/tests -t tests/screen-ocr
```

Without the fixture path, tests that use the original image and OCR fixtures are skipped. The fixtures remain in the source checkout. The browser regression uses an isolated server and a synthetic engine to exercise the application lifecycle.
