# CI image implementation plan

**Goal** — Make application check times more predictable by moving FFmpeg and Chromium setup out of routine GitHub Actions runs.

**Architecture** — Publish a dedicated `ci` stage from the existing Dockerfile. Run `checks` against the PR checkout in a public image pinned by digest. On a separate Ubuntu runner, reuse that image for the `ci` stage of routine container builds. Build the application from the checkout and exercise the original Dockerfile on changes to the build definition and at release time.

**Rollout** — The first merge to `main` triggers publication. Application checks still install their tools on Ubuntu until a follow-up PR pins the public image. See [activation and rollback commands](../CONTRIBUTING.md#ci-tools-image).

**Scope** — Follow [project guidance](../AGENTS.md) and preserve the checks in [ci.yml](../.github/workflows/ci.yml). Publishing, changing visibility and merging require separate owner authorization.

## Baseline and constraints

[PR #15](https://github.com/GKhotyan/meeting-assistant/actions/runs/49343273421/job/151844115969?pr=15) spent 15 min 13 s installing FFmpeg. [The same branch's push](https://github.com/GKhotyan/meeting-assistant/actions/runs/49343224010) took 21 s for that step. Production builds still use APT.

The nine preceding [CI runs](https://github.com/GKhotyan/meeting-assistant/actions/workflows/ci.yml) from December 12–14, 2026 provide a baseline. The slow PR is shown separately so future comparisons can distinguish typical performance from delays.

| Sample | FFmpeg and Playwright setup | Total `checks` time |
| --- | ---: | ---: |
| Median of nine runs | 39 s | 3 min 25 s |
| Maximum of nine runs | 58 s | 3 min 47 s |
| Slow PR | 15 min 39 s | 18 min 16 s |

## Review focus

- A fresh checkout must pass before the first GHCR image exists.
- A Playwright upgrade must be testable before it merges.
- Fork PRs must be able to pull the image without receiving publishing credentials.
- The CI image must contain no application files or application startup configuration.
- A bad image must be reversible without rebuilding or overwriting an old tag.

## 1. Separate the tools from the application

- [x] In [Dockerfile](../Dockerfile), add a global `ARG PLAYWRIGHT_VERSION=1.56.0` matching `package-lock.json`. Use `mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble` for the `ci` stage. Install FFmpeg, verify ffprobe and expose `CI_PLAYWRIGHT_VERSION` for a lockfile check.
- [x] Derive `base` from `ci`. Keep PulseAudio, Fluxbox, X11 utilities, tini, application environment, files, npm dependencies, build, entrypoint and health check in `base`. Preserve `ocr` and the final default `standard` target.
- [x] Build the tools image locally with `docker build --target ci -t meeting-assistant:ci-tools .`. Check `ffmpeg -version`, `ffprobe -version` and the absence of application files and startup settings. Build both production targets and run their existing isolated checks.

## 2. Publish from trusted source

- [x] Add [ci-image.yml](../.github/workflows/ci-image.yml) for pushes to `main` changing the Dockerfile or publisher, plus manual dispatch on `main`. Build only `ci` for Linux amd64. Restrict `packages: write` to the publishing job and keep `contents: read`. Never check out PR code in that job.
- [x] Accept an optional manual `playwright_version` as a strict numeric X.Y.Z build argument. Reject malformed input before building. Keep the registry and base repository fixed. On ordinary builds check the Dockerfile default against the lockfile.
- [x] Configure the publisher to smoke-test both media tools and launch Chromium with the matching Playwright version before pushing. Use a unique tag per build under `ghcr.io/gkhotyan/meeting-assistant-ci` and report the full registry digest in the job summary.
- [x] Validate both workflows and [test valid, invalid and mismatched versions](../tests/ci-image.test.ts) without pushing.

## 3. Switch application checks in two stages

- [x] Move unconditional `docker compose config --quiet` to `container-checks` before the standard build. Preserve the existing standard regressions, conditional OCR validation and isolated OCR smoke test. Keep host installation in `checks` until a real digest exists.
- [x] Test [the activation script](../scripts/pin-ci-image.cjs) with a fixture digest on a temporary workflow copy. The first activation writes a literal `ghcr.io/gkhotyan/meeting-assistant-ci@sha256:…` in `checks.container.image`, sets `--shm-size=1g` and removes both host installation steps. Reject invalid digests. Never commit a dummy pin.
- [x] Preserve checkout, setup-node 22, npm cache, `npm ci`, typecheck, unit, vendor, build, smoke and browser steps. Verify the image version against the checked-out lockfile, both media tools and a Chromium launch before the suite. Verify that only the pin changes on subsequent updates.
- [ ] After authorized publication, set the GHCR package to public, verify anonymous pull by digest and activate it in a follow-up PR. Confirm the full suite passes on a fork PR without package credentials. Update [Contributing](../CONTRIBUTING.md#ci-tools-image) to reflect activation.

## 4. Bound slow container builds and avoid duplicate runs

The [push of 142dd965](https://github.com/GKhotyan/meeting-assistant/actions/runs/49343224010/job/151843942078) completed the standard build in 38 min 56 s. Its log showed a slow Playwright layer download from MCR. The nine comparison builds took 33–55 seconds with a median of 38 seconds, including 33 seconds for the [PR build of the same commit](https://github.com/GKhotyan/meeting-assistant/actions/runs/49343273421/job/151844116477).

- [x] In `.github/workflows/ci.yml`, run on PRs, pushes to `main`, all tag pushes, published releases and manual dispatch. Group runs by PR number and cancel superseded PR runs. Give other events distinct groups.
- [x] Limit `container-checks` to 30 minutes and each standard and OCR build to 10 minutes. Pull the selected base once before building, with a three-minute timeout per attempt and one retry. Fail after the second unsuccessful attempt. Keep the existing OCR selection and isolated test commands.
- [x] Before activation, pull the Dockerfile's Playwright base. After activation use the same public digest as `checks` for routine PRs and ordinary pushes to `main`. Pass `--build-context ci=docker-image://…` to both targets with Buildx and load the resulting images for local tests. Use the runner's default Docker builder so both builds share local layers.
- [x] Exercise the complete Dockerfile from MCR when the Dockerfile changes, the comparison base is missing or invalid, or the event is a tag, release or manual run. Keep local Compose builds and the trusted publisher on their original source paths.
- [x] Update `scripts/pin-ci-image.cjs` so one activation, update or rollback synchronizes both jobs. Reject partial or inconsistent pins before writing. Document the event and image selection rules in `CONTRIBUTING.md`.
- [x] Test the real workflow on a temporary copy, including initial activation, updates and rollback. Check event selection, image choice, bounded pull retries and failures with offline fixtures. Lint both workflow states and build both targets locally with the override. Verify that the override skips the original Playwright download and retains the standard and OCR checks.
- [ ] After activation on GitHub, verify a routine PR, a new commit on the same PR, a Dockerfile change and a manual full build. Compare container timings and registry downloads with the baseline separately from application checks.

## 5. Upgrade, roll back and measure

- [ ] For a Playwright upgrade, dispatch the publisher on `main` with the next version first. Update the Dockerfile default, package manifest, lockfile and tested digest in one PR. For a tools-only rebuild, update just the digest after verification. A rebuild never silently changes running checks.
- [ ] Test rollback by restoring the previous digest, reverting version changes together when applicable. Before a first successful switch, revert the activation PR to recover host installation.
- [ ] Compare at least five ordinary runs before and after the switch. Report median and worst setup and total `checks` times, including container initialization. Record retries and failures separately. Verify a fresh runner needs no APT or browser installation in `checks`.
