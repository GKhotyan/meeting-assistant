const { readFileSync, writeFileSync } = require("node:fs");

const [, , digest = "", file = ".github/workflows/ci.yml"] = process.argv;
if (digest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
  console.error("Provide a sha256: digest with 64 lowercase hexadecimal characters.");
  process.exit(1);
}

const workflow = readFileSync(file, "utf8");
const checks = workflow.match(/^  checks:\n(?:^ {4}[^\n]*\n|^\n)+/m)?.[0];
const containers = workflow.match(/^  container-checks:\n(?:^ {4}[^\n]*\n|^\n)+/m)?.[0];
const image = `      image: ghcr.io/gkhotyan/meeting-assistant-ci@${digest}`;
const containerImage = `      CI_TOOLS_IMAGE: ghcr.io/gkhotyan/meeting-assistant-ci@${digest}`;
const pinnedImage = /^      image: (ghcr\.io\/gkhotyan\/meeting-assistant-ci@sha256:[0-9a-f]{64})$/m;
const pinnedContainer = /^      CI_TOOLS_IMAGE: (ghcr\.io\/gkhotyan\/meeting-assistant-ci@sha256:[0-9a-f]{64})$/m;
const emptyContainer = /^      CI_TOOLS_IMAGE: ""$/m;
const [steps, ffmpeg, browser, install] = [
  "    steps:\n",
  "      - name: Install FFmpeg\n        run: sudo apt-get update && sudo apt-get install -y ffmpeg\n",
  "      - run: npx playwright install --with-deps chromium\n",
  "      - run: npm ci\n",
];
const checksPin = checks?.match(pinnedImage)?.[1];
const containerPin = containers?.match(pinnedContainer)?.[1];
const verifyTools = "      - name: Verify CI image tools\n";
let updatedChecks;
let updatedContainers;
if (!checks || !containers || containers.match(/^      CI_TOOLS_IMAGE:/gm)?.length !== 1) {
  console.error("Could not recognize the checks and container-checks jobs. Review the workflow before pinning.");
  process.exit(1);
}
if (checksPin && checksPin === containerPin &&
    checks.includes(verifyTools) && !checks.includes(ffmpeg) && !checks.includes(browser)) {
  updatedChecks = checks.replace(pinnedImage, image);
  updatedContainers = containers.replace(pinnedContainer, containerImage);
} else if (emptyContainer.test(containers) && !checks.includes("\n    container:") &&
    !checks.includes(verifyTools) && [steps, ffmpeg, browser, install].every(step => checks.includes(step))) {
  updatedChecks = checks
    .replace(steps, `    container:
${image}
      options: --shm-size=1g
${steps}`)
    .replace(ffmpeg, "")
    .replace(browser, "")
    .replace(install, `${install}${verifyTools.trimEnd()}
        run: |
          node -e 'const version = require("./package-lock.json").packages["node_modules/playwright"].version;
            if (version !== process.env.CI_PLAYWRIGHT_VERSION) {
              throw new Error("CI image Playwright version " + process.env.CI_PLAYWRIGHT_VERSION + " does not match lockfile version " + version);
            }'
          ffmpeg -version
          ffprobe -version
          node -e 'require("playwright").chromium.launch().then(browser => browser.close())'
`);
  updatedContainers = containers.replace(emptyContainer, containerImage);
} else {
  console.error("Could not recognize the checks job and container-checks image pins as a consistent pair. Review the workflow before pinning.");
  process.exit(1);
}

writeFileSync(file, workflow.replace(checks, () => updatedChecks).replace(containers, () => updatedContainers));
