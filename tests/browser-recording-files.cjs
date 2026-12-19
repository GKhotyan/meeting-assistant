// Run in the application's Playwright image with the repository mounted at /work.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

(async () => {
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    let polls = 0;
    const files = [
      { id: "audio", kind: "audio", bytes: 1048576 },
      { id: "screen", kind: "screen", bytes: 2097152 },
      ...Array.from({ length: 419 }, (_, i) => ({ id: `shot-${i}`, kind: "screenshot", bytes: 102400, startedAtMs: 1793103679684 + i * 5000 })),
    ];
    await page.route("http://recordings.test/**", async route => {
      const path = new URL(route.request().url()).pathname;
    if (path === '/api/plugins') return route.fulfill({json:{plugins:[]}});
      if (path === "/api/projects") return route.fulfill({json:{projects:[]}});
      if (path === "/api/recording-space") return route.fulfill({ json: { availableBytes: 128 * 1024 ** 2, minimumStartBytes: 256 * 1024 ** 2 } });
      if (path === "/api/sessions/fixture/storage") return route.fulfill({ json: {
        finalAudioBytes: 1048576, recoveryChunkBytes: 8192, temporaryBytes: 4096, availableBytes: 128 * 1024 ** 2,
      } });
      if (path === "/api/sessions/fixture") return route.fulfill({ json: {
        id: "fixture", meetingName: "Design meeting", botName: "Assistant", createdAt: "2026-10-27T12:21:08Z",
        status: "completed", files: [{ ...files[0], name: "audio.webm", status: "ready" }],
      } });
      if (path.startsWith("/api/")) {
        const data = path === "/api/sessions" ? { sessions: [{ id: "fixture", meetingName: "Design meeting", botName: "Assistant", createdAt: "2026-10-27T12:21:08Z", status: "completed", files }] }
          : path === "/api/schedules" ? { schedules: [] } : { botName: "Assistant", recordingMode: "screenshots" };
        if (path === "/api/sessions") polls++;
        return route.fulfill({ json: data });
      }
      const file = path === "/" ? "index.html" : path.slice(1);
      await route.fulfill({ body: readFileSync(require("node:path").join(__dirname, "../public", file)), contentType: file.endsWith("css") ? "text/css" : file.endsWith("js") ? "text/javascript" : "text/html" });
    });
    await page.goto("http://recordings.test/");
    const card = page.locator("#sessions article");
    await card.getByRole("button", { name: "Details" }).click();
    const details = card.locator("details.screenshots");
    await details.waitFor();
    assert.match(await details.locator("summary").innerText(), /419/);
    assert.equal(await details.getAttribute("open"), null);
    assert.equal(await card.locator("a.download:visible").count(), 2);
    assert.match(await card.getByRole("link", { name: /Audio/ }).getAttribute("href"), /\/files\/audio$/);
    assert.match(await card.getByRole("link", { name: /video/i }).getAttribute("href"), /\/files\/screen$/);
    await page.screenshot({ path: (process.env.OUTPUT_DIR || "/tmp") + "/files-collapsed.png", fullPage: true });
    await details.locator("summary").click();
    assert.equal(await card.locator("a.download:visible").count(), 421);
    assert.match(await details.getByRole("link").first().getAttribute("href"), /\/files\/shot-0$/);
    const before = polls;
    await page.waitForTimeout(2300);
    assert.ok(polls > before);
    assert.notEqual(await details.getAttribute("open"), null, "polling must keep the list expanded");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: (process.env.OUTPUT_DIR || "/tmp") + "/files-mobile.png", fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await details.locator("summary").click();
    await page.waitForTimeout(2300);
    assert.equal(await details.getAttribute("open"), null);
    await page.locator("#record-meeting").click();
    await page.locator("#record-space").filter({ hasText: "128.0 MiB free" }).waitFor();
    assert.match(await page.locator("#record-space").innerText(), /Starting requires 256.0 MiB/);
    await page.locator("#close-record").click();
    await page.evaluate(() => { location.hash = "meeting/fixture/recording"; });
    await page.getByRole("button", { name: "Check storage usage" }).click();
    const usage = page.locator("#meeting-storage-usage");
    await usage.filter({ hasText: "Final audio 1.0 MiB" }).waitFor();
    assert.match(await usage.innerText(), /Recovery chunks 8.0 KiB · Other temporary data 4.0 KiB/);
    console.log("RECORDING_FILES_PASS: grouped downloads, collapsed count, expansion, polling, mobile layout, and recording storage");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
