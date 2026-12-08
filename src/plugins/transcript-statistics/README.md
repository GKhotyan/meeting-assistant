# Transcript Statistics

A complete, disabled-by-default Plugin API v1 reference. Enable it in Settings → Plugins, open a meeting and choose Statistics. It requires a completed transcript, no API keys, external services or paid requests.

`manifest.ts` declares the stable ID and meeting tab. `backend/index.ts` uses only Plugin SDK snapshots and exposes the read-only `statistics` route. `frontend/index.js` is built into a local ESM bundle and imported only when an active Statistics tab opens. Registration is explicit in `src/plugins/index.ts`, the browser loader, build command and asset allowlist.

Metrics: whitespace-separated word count, segment count, distinct anonymous speaker IDs, recognized segment range, language, provider and model. Missing data is Unavailable. Speaker numbers do not identify participants; segment range does not measure full meeting duration. Legacy transcripts without provider metadata are interpreted as Deepgram by the context adapter.

The plugin does not change recordings, transcripts or summaries and does not subscribe to events or summary hooks. The browser mount checks cancellation and returns cleanup. Backend gating remains effective even when requests are made manually.

For a new plugin, copy this directory's structure, choose a new manifest ID, keep imports within your directory and the public SDK, register the plugin and test its lifecycle/routes/UI. See [Plugin development](../../../docs/plugin-development.md) and the manager, API, hook and browser tests.
