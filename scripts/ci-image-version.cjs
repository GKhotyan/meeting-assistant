const { readFileSync } = require("node:fs");

const requested = process.argv[2] ?? "";
const version = requested || readFileSync("Dockerfile", "utf8")
  .match(/^ARG PLAYWRIGHT_VERSION=(.*)$/m)?.[1];

if (!version || version.trim() !== version || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)) {
  console.error("Playwright version must be numeric X.Y.Z.");
  process.exit(1);
}

if (!requested) {
  const lockVersion = JSON.parse(readFileSync("package-lock.json", "utf8"))
    .packages?.["node_modules/playwright"]?.version;
  if (version !== lockVersion) {
    console.error(`Dockerfile Playwright version ${version} does not match lockfile version ${lockVersion}.`);
    process.exit(1);
  }
}

console.log(version);
