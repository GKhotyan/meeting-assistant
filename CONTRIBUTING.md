# Contributing

Meeting Assistant is a self-hosted modular monolith for recording, transcription and meeting summaries. Keep installation and development simple: one repository, one mandatory Compose service and explicit TypeScript contracts.

## Report an issue or suggest an improvement

Search [open issues](https://github.com/GKhotyan/meeting-assistant/issues) before opening a new one. For a bug, include the commit or version, OS, deployment method, steps to reproduce, and expected and actual behavior. Use synthetic data and redact credentials, meeting links, recordings and transcripts from any logs or screenshots. For a feature request, describe the workflow and the outcome you need. For a code or documentation contribution, open a focused pull request with the relevant checks.

## Local development

Use Node.js 22+, Python 3 with Unix `fcntl`, npm and FFmpeg/ffprobe. Install dependencies with `npm ci`.

Select local checks using the [project verification rules](AGENTS.md#checks). For an isolated change, run the relevant module tests and typecheck TypeScript changes. Add integration or browser checks when a user workflow crosses the changed boundary. Changes to shared contracts, persistence, security, or startup warrant the full unit suite and checks for affected consumers. CI runs the broader checks defined in the repository workflows.

For browser checks with a system Chrome, set `PLAYWRIGHT_CHANNEL=chrome`. The alternative is to install Playwright Chromium with `npx playwright install chromium`. Browser tests and API fixtures use temporary directories with anonymous data and mock transports. Never use real credentials, paid API calls or live Zoom meetings in automated tests.

Use the Docker `standard` target for routine container verification. The full `npm run test:browser` suite includes the dedicated Screen OCR scenario. Follow the [Screen OCR maintenance policy](AGENTS.md#screen-ocr--maintenance-only) when selecting local checks and reporting their scope.

Read [Architecture](docs/architecture.md), [Provider development](docs/provider-development.md), [Plugin development](docs/plugin-development.md) and root/local AGENTS.md before changing module boundaries. Add new providers through their public interfaces and composition-root registration. Keep plugin work inside its own directory and Plugin SDK; amend registration and build resources only as required.

Preserve existing HTTP responses, recording/session JSON, UUID-only directories, schedules, prompts, legacy transcript fingerprints and encrypted credentials. Use nondestructive, idempotent migrations only when necessary and test them on anonymous temporary fixtures. Never remove existing regression tests to make CI pass. `npm test` discovers nested `.test.ts` files and includes architecture/cycle checks.

Keep changes focused and explain behavior, compatibility risks and validation in the pull request. Use English for the application UI and technical documentation, and preserve user meeting content in its original language. Follow the [presentation standards](AGENTS.md#presentation). Keep vendor attribution and describe modifications in THIRD_PARTY_NOTICES.md. No runtime plugin downloads, arbitrary JavaScript execution, new mandatory services or provider-specific logic in Core.

Never commit `data/`, `.env`, recordings, API keys, account state or master keys. Credential errors must fail closed. Do not delete runtime data or run `docker compose down -v` against a user's installation. Obtain project-owner authorization before publishing images, committing or pushing on their behalf.

## CI tools image

The `checks` job runs in a public CI image pinned by digest. The separate `container-checks` job validates Compose and runs the production image checks on Ubuntu.

CI runs on pull requests, pushes to `main`, all tag pushes, published releases and manual dispatches. A new run for a pull request cancels any superseded run for that PR. Other events run independently.

For routine pull requests and pushes to `main`, `container-checks` uses the same public digest as `checks` when the Dockerfile matches the comparison base. The CI image supplies the `ci` stage, and both production targets build from the current checkout. Dockerfile changes, missing or invalid comparison bases, tag pushes, releases and manual runs exercise the full Dockerfile from its Microsoft base. Those runs also include OCR checks. Routine runs include OCR when inputs to the production images or their checks change.

The container job has a 30-minute limit. It pulls the selected image before building, with a three-minute limit per attempt and one retry. Standard and OCR builds use the default Docker builder, with ten minutes allowed for each build.

The [Publish CI image workflow](.github/workflows/ci-image.yml) runs automatically when changes to the Dockerfile, the publisher or its version script reach `main`. It can also run manually on `main`. It builds and smoke-tests the Linux amd64 `ci` target, publishes each build under a unique tag and records the registry digest in the job summary. Retain images referenced by current and previous pins.

Obtain owner approval before merging the publisher and making the package public. When updating the pin, set `digest` to the `sha256:…` value from the publish summary and verify the pull with an unauthenticated Docker client.

```sh
docker pull --platform linux/amd64 "ghcr.io/gkhotyan/meeting-assistant-ci@$digest"
node scripts/pin-ci-image.cjs "$digest"
git diff -- .github/workflows/ci.yml
```

Submit the pin in a follow-up PR and verify the full suite on a fork PR. The activated `checks` job pulls the public image anonymously and checks its Playwright version against the checked-out lockfile before launching Chromium and running the suite. The pin script updates both jobs together and rejects incomplete or mismatched pins. To preview the change, pass a copy of the workflow as the second argument to the script.

For a Playwright upgrade, dispatch the publisher on `main` with the next `playwright_version` first. Use the resulting digest in the same PR as the Dockerfile default, package manifest and lockfile updates. A tools-only refresh changes just the digest in both jobs. To roll back, run the pin script with the previous digest and revert any accompanying Playwright version changes together. Reverting the first activation restores host installation and direct pulls from MCR.

After activation, compare at least five ordinary runs from before and after the switch. Report the median and worst setup and total `checks` times, including container initialization. Record retries and failures separately. Verify a fresh runner skips the FFmpeg and Chromium installation steps.
