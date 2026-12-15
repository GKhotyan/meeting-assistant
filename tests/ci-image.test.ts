import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const firstDigest = `sha256:${"a".repeat(64)}`;
const secondDigest = `sha256:${"b".repeat(64)}`;
const pinnedImage = `ghcr.io/gkhotyan/meeting-assistant-ci@${firstDigest}`;
const actualWorkflow = readFileSync(".github/workflows/ci.yml", "utf8");

function run(script: string, cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [resolve("scripts", script), ...args], { cwd, encoding: "utf8" });
}

test("the publisher defaults to the lockfile version and accepts a numeric override", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ma-ci-version-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "Dockerfile"), "ARG PLAYWRIGHT_VERSION=1.56.0\n");
  writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({
    packages: { "node_modules/playwright": { version: "1.56.0" } },
  }));
  for (const [args, expected] of [[[], "1.56.0"], [["1.57.0"], "1.57.0"]] as const) {
    const result = run("ci-image-version.cjs", cwd, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected);
  }
  for (const invalid of ["v1.57.0", "latest", "1.57.0-beta", "1.57.0\n", "1.57.00"]) {
    const result = run("ci-image-version.cjs", cwd, invalid);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /numeric X\.Y\.Z/);
  }
  writeFileSync(join(cwd, "Dockerfile"), "ARG PLAYWRIGHT_VERSION=1.55.0\n");
  const mismatch = run("ci-image-version.cjs", cwd);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Dockerfile.*does not match.*lockfile/);
});

test("pinning switches both jobs in the real workflow and subsequent updates only replace the digest", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ma-ci-pin-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const workflow = join(cwd, "ci.yml");
  writeFileSync(workflow, actualWorkflow);
  const activate = run("pin-ci-image.cjs", cwd, firstDigest, workflow);
  assert.equal(activate.status, 0, activate.stderr);
  const active = readFileSync(workflow, "utf8");
  assert.ok(active.includes(`    container:
      image: ${pinnedImage}
      options: --shm-size=1g
`));
  assert.doesNotMatch(active, /apt-get|playwright install/);
  assert.match(active, /npm ci[\s\S]+CI_PLAYWRIGHT_VERSION[\s\S]+ffmpeg -version[\s\S]+ffprobe -version[\s\S]+chromium.launch[\s\S]+npm run typecheck/);
  assert.equal(active.slice(active.indexOf("  container-checks:")),
    actualWorkflow.slice(actualWorkflow.indexOf("  container-checks:"))
      .replace(/^      CI_TOOLS_IMAGE: [^\n]+$/m, `      CI_TOOLS_IMAGE: ${pinnedImage}`));

  const update = run("pin-ci-image.cjs", cwd, secondDigest, workflow);
  assert.equal(update.status, 0, update.stderr);
  assert.equal(readFileSync(workflow, "utf8"), active.replaceAll(firstDigest, secondDigest));

  const rollback = run("pin-ci-image.cjs", cwd, firstDigest, workflow);
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(readFileSync(workflow, "utf8"), active);

  for (const inconsistent of [
    active.replace(pinnedImage, `ghcr.io/gkhotyan/meeting-assistant-ci@${secondDigest}`),
    active.replace(`CI_TOOLS_IMAGE: ${pinnedImage}`, 'CI_TOOLS_IMAGE: ""'),
    active.replace(/^    container:\n      image: [^\n]+\n      options: --shm-size=1g\n/m, ""),
  ]) {
    writeFileSync(workflow, inconsistent);
    const result = run("pin-ci-image.cjs", cwd, secondDigest, workflow);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /consistent pair/);
    assert.equal(readFileSync(workflow, "utf8"), inconsistent);
  }
});

test("pinning rejects malformed digests and unexpected workflow layouts without writing", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ma-ci-pin-invalid-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const workflow = join(cwd, "ci.yml");
  const changedWorkflow = actualWorkflow.replace("  checks:\n", "  renamed-checks:\n");
  for (const [digest, contents, error] of [
    ["latest", actualWorkflow, /sha256/],
    [`${firstDigest}\n`, actualWorkflow, /sha256/],
    [firstDigest, changedWorkflow, /checks and container-checks jobs/],
  ] as const) {
    writeFileSync(workflow, contents);
    const result = run("pin-ci-image.cjs", cwd, digest, workflow);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(readFileSync(workflow, "utf8"), contents);
  }
});

function workflowRunBlock(name: string) {
  const step = actualWorkflow.split(`      - name: ${name}\n`)[1]?.split(/^      - /m)[0];
  const body = step?.split("        run: |\n")[1]?.trimEnd();
  assert.ok(body, `Missing run block for ${name}`);
  return body.replace(/^ {10}/gm, "");
}

function bash(script: string, cwd: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("CI triggers and concurrency cover PRs, main, all tags, releases and manual runs", () => {
  assert.match(actualWorkflow, /^on:\n  push:\n    branches: \[main\]\n    tags: \['\*\*'\]\n  pull_request:\n  release:\n    types: \[published\]\n  workflow_dispatch:\n/m);
  assert.match(actualWorkflow, /group: .*format\('ci-pr-\{0\}', github\.event\.pull_request\.number\).*format\('ci-run-\{0\}-\{1\}', github\.run_id, github\.run_attempt\)/);
  assert.ok(actualWorkflow.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"));
  assert.match(actualWorkflow, /^  container-checks:\n    runs-on: ubuntu-24\.04\n    timeout-minutes: 30$/m);
  assert.equal(actualWorkflow.match(/^        timeout-minutes: 10$/gm)?.length, 2);
});

test("the workflow selects the correct base and OCR policy for the code being checked out", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ma-ci-selection-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "scripts"));
  mkdirSync(join(cwd, "src"));
  for (const file of ["Dockerfile", "package-lock.json", "scripts/ci-image-version.cjs"]) {
    copyFileSync(file, join(cwd, file));
  }
  const output = join(cwd, "output");
  function git(...args: string[]) {
    const result = spawnSync("git", [
      "-c", "user.name=CI fixture", "-c", "user.email=ci@example.invalid",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function commit(...files: string[]) {
    git("add", "--", ...files);
    git("commit", "-m", "Fixture");
    return git("rev-parse", "HEAD");
  }
  git("init");
  const base = commit("Dockerfile", "package-lock.json", "scripts/ci-image-version.cjs");
  const tree = git("rev-parse", "HEAD^{tree}");
  writeFileSync(join(cwd, "README.md"), "# Fixture\n");
  const docs = commit("README.md");
  writeFileSync(join(cwd, "src/fixture.ts"), "export {};\n");
  const source = commit("src/fixture.ts");
  const version = run("ci-image-version.cjs", cwd);
  assert.equal(version.status, 0, version.stderr);
  const microsoftImage = `mcr.microsoft.com/playwright:v${version.stdout.trim()}-noble`;

  const selection = workflowRunBlock("Select base image and OCR checks");
  function select(event: string, ref: string, sha: string, pin: string, expectedImage: string, expectedOCR: boolean) {
    writeFileSync(output, "");
    const result = bash(selection, cwd, {
      BASE_SHA: sha, CI_TOOLS_IMAGE: pin, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_OUTPUT: output,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, "utf8"),
      `ci_context=${expectedImage === microsoftImage ? "" : expectedImage}\nocr=${expectedOCR}\nbase_image=${expectedImage}\n`);
  }

  select("pull_request", "refs/pull/42/merge", docs, "", microsoftImage, true);
  select("pull_request", "refs/pull/42/merge", docs, pinnedImage, pinnedImage, true);
  select("pull_request", "refs/pull/42/merge", source, pinnedImage, pinnedImage, false);
  select("push", "refs/heads/main", docs, pinnedImage, pinnedImage, true);
  select("push", "refs/heads/main", base, pinnedImage, pinnedImage, true);
  for (const invalid of ["", "HEAD", "0".repeat(40), "f".repeat(40), tree]) {
    select("pull_request", "refs/pull/42/merge", invalid, pinnedImage, microsoftImage, true);
    select("push", "refs/heads/main", invalid, pinnedImage, microsoftImage, true);
  }
  select("push", "refs/tags/releases/v1", source, pinnedImage, microsoftImage, true);
  select("release", "refs/tags/v1", source, pinnedImage, microsoftImage, true);
  select("workflow_dispatch", "refs/heads/main", source, pinnedImage, microsoftImage, true);
  writeFileSync(join(cwd, "Dockerfile"), `${readFileSync("Dockerfile", "utf8")}\n# Fixture\n`);
  commit("Dockerfile");
  select("pull_request", "refs/pull/42/merge", source, pinnedImage, microsoftImage, true);
  select("push", "refs/heads/main", source, pinnedImage, microsoftImage, true);
});

test("the selected base pull has a three-minute cap and stops after the second failure", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ma-ci-pull-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const selection = workflowRunBlock("Pull base image");
  const log = join(cwd, "log");
  const stub = `timeout() {
    printf '%s\\n' "$*" >> "$LOG"
    local attempts
    attempts="$(wc -l < "$LOG")"
    (( attempts > FAILURES ))
  }`;
  for (const [failures, attempts, status] of [[0, 1, 0], [1, 2, 0], [2, 2, 1]]) {
    writeFileSync(log, "");
    const result = bash(`${stub}\n${selection}`, cwd, {
      LOG: log, BASE_IMAGE: pinnedImage, FAILURES: String(failures),
    });
    assert.equal(result.status, status, result.stderr);
    assert.equal(readFileSync(log, "utf8"), `--signal=KILL 3m docker pull ${pinnedImage}\n`.repeat(attempts));
    assert.equal(result.stdout.includes("Retrying once."), failures > 0);
  }
});

test("both production builds load local images and pass the pinned CI context only when selected", () => {
  for (const target of ["standard", "ocr"]) {
    assert.ok(actualWorkflow.includes(`TARGET: ${target}\n        shell: bash\n        run: bash scripts/build-ci-target.sh`));
    for (const ciContext of ["", pinnedImage]) {
      const result = bash("docker() { printf '%s\\n' \"$@\"; }; source scripts/build-ci-target.sh", ".", {
        CI_CONTEXT: ciContext, TARGET: target,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trimEnd().split("\n"), [
        "buildx", "build", "--load",
        ...(ciContext ? ["--build-context", `ci=docker-image://${ciContext}`] : []),
        "--target", target, "--tag", `meeting-assistant:ci-${target}`, ".",
      ]);
    }
  }
});
