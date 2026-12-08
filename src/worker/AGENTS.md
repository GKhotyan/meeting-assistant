# Recording worker

Preserve the isolated process, IPC, Playwright/Chromium, FFmpeg, PulseAudio and graceful cleanup. Keep compiled main at dist/src/worker/main.js and browser capture at dist/capture.js. Never import plugins or Plugin Manager. Refactoring should normally change imports only; behavior changes require focused lifecycle/media/recovery tests. Do not use real Zoom meetings or credentials for automated validation.
