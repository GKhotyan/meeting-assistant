# Contributing

Meeting Assistant is a self-hosted modular monolith for recording, transcription and meeting summaries. Keep installation and development simple: one repository, one mandatory Compose service and explicit TypeScript contracts.

Use Node.js 22+, npm and FFmpeg/ffprobe. Install dependencies with `npm ci`. Run:

```sh
npm run typecheck
npm test
npm run test:vendor
npm run build
npm run test:smoke
npx playwright install chromium
npm run test:browser
docker compose config --quiet
docker compose build
```

For browser checks with a system Chrome, set `PLAYWRIGHT_CHANNEL=chrome`. CI installs its own Chromium. Browser tests and API fixtures use temporary directories; do not use real credentials, paid API calls or live Zoom meetings in automated tests.

Read [Architecture](docs/architecture.md), [Provider development](docs/provider-development.md), [Plugin development](docs/plugin-development.md) and root/local AGENTS.md before changing module boundaries. Add new providers through their public interfaces and composition-root registration. Keep plugin work inside its own directory and Plugin SDK; amend registration and build resources only as required.

Preserve existing HTTP responses, recording/session JSON, UUID-only directories, schedules, prompts, legacy transcript fingerprints and encrypted credentials. Use nondestructive, idempotent migrations only when necessary and test them on anonymous temporary fixtures. Never remove existing regression tests to make CI pass. `npm test` discovers nested `.test.ts` files and includes architecture/cycle checks.

Keep changes focused and explain behavior, compatibility risks and validation in the pull request. Application UI and technical documentation use English; preserve user meeting content in its original language. Follow the [presentation standards](.agents/skills/meeting-assistant-presentation/SKILL.md). Keep vendor attribution and describe modifications in THIRD_PARTY_NOTICES.md. No runtime plugin downloads, arbitrary JavaScript execution, new mandatory services or provider-specific logic in Core.

Never commit `data/`, `.env`, recordings, API keys, account state or master keys. Credential errors must fail closed. Do not delete runtime data or run `docker compose down -v` against a user's installation. Obtain project-owner authorization before publishing images, committing or pushing on their behalf.
