#!/usr/bin/env bash
set -euo pipefail

node --version
case "$1" in
  standard)
    BIND_ADDRESS=127.0.0.1 ./deploy/entrypoint.sh &
    app_pid=$!
    trap 'kill "$app_pid" 2>/dev/null || true; wait "$app_pid" || true' EXIT
    if ! node - <<'JS'
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch('http://127.0.0.1:8088/health', { signal: AbortSignal.timeout(200) });
      if (response.ok) return;
    } catch {}
    await delay(200);
  }
  throw Error('Container failed to become healthy');
})().catch(error => { console.error(error); process.exitCode = 1; });
JS
    then
      cat /tmp/xvfb.log /tmp/fluxbox.log /tmp/pulse.log >&2 || true
      exit 1
    fi
    node tests/support/recording-environment.cjs
    node scripts/browser-tests.cjs container
    ;;
  ocr)
    export PYTHONPATH=/app/src/plugins/screen-ocr/scenarios/jira-issue-timeline
    "$SCREEN_OCR_PYTHON" -B -m jira_ocr --check
    "$SCREEN_OCR_PYTHON" -B - <<'PY'
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from PIL import Image

with TemporaryDirectory(prefix='ma-ci-ocr-') as directory:
    frame = Path(directory) / 'screenshot-0-1795996800000.jpg'
    Image.new('RGB', (1280, 720), 'white').save(frame)
    report = json.loads(subprocess.check_output(
        [sys.executable, '-B', '-m', 'jira_ocr', directory], text=True,
    ))
    assert report['issueKeys'] == []
    assert report['intervals'] == []
    assert report['firstCaptureMs'] == 1795996800000
    print('OCR engine passed: eng/rus, synthetic frame and capture timestamp')
PY
    ;;
  *)
    echo "Usage: $0 standard|ocr" >&2
    exit 2
    ;;
esac
