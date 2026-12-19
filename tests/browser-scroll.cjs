const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      id: `meeting-${i}`, meetingName: `Meeting ${i}`, botName: "Assistant",
      createdAt: "2026-10-27T12:00:00Z", status: "completed", detailVersion: 1,
      files: [{ id: "audio", kind: "audio", bytes: 1048576 },
        ...Array.from({ length: 30 }, (_, n) => ({ id: `shot-${n}`, kind: "screenshot", bytes: 1024, startedAtMs: 1793103679684 + n * 5000 }))],
    }));
    const addScreenshot = (session, id) => {
      session.files.push({ id, kind: "screenshot", bytes: 1024, startedAtMs: Date.now() });
      session.detailVersion++;
    };
    let sessionRequests = 0;
    const detailRequests = [];
    await page.route("http://scroll.test/**", async route => {
      const { pathname: path, searchParams } = new URL(route.request().url());
      if (path === "/api/sessions" && searchParams.get("view") === "cards") {
        sessionRequests++;
        const cards = sessions.map(({ files, ...card }) => card);
        const tag = '"' + cards.map(card => card.detailVersion).join('-') + '"';
        const headers = { ETag: tag };
        if (route.request().headers()["if-none-match"] === tag) return route.fulfill({ status: 304, headers });
        return route.fulfill({ headers, json: { sessions: cards } });
      }
      const session = sessions.find(meeting => path === "/api/sessions/" + meeting.id);
      if (session) {
        detailRequests.push(session.id);
        return route.fulfill({ json: session });
      }
      if (path === "/api/plugins") return route.fulfill({ json: { plugins: [] } });
      if (path === "/api/projects") return route.fulfill({ json: { projects: [] } });
      if (path === "/api/schedules") return route.fulfill({ json: { schedules: [] } });
      if (path.startsWith("/api/")) return route.fulfill({ json: {} });
      const file = path === "/" ? "index.html" : path.slice(1);
      return route.fulfill({ body: readFileSync(join(__dirname, "../public", file)), contentType: file.endsWith("js") ? "text/javascript" : file.endsWith("css") ? "text/css" : "text/html" });
    });
    for (const width of [1100, 390]) {
      detailRequests.length = 0;
      await page.setViewportSize({ width, height: 800 });
      await page.goto("http://scroll.test/");
      const cards = page.locator("#sessions article");
      await cards.first().waitFor();
      assert.deepEqual(detailRequests, [], "collapsed cards should not load manifests");
      const first = cards.first();
      await first.getByRole("button", { name: /^Details/ }).click();
      const firstShots = first.locator(".screenshot-list");
      await firstShots.locator("a").first().waitFor({ state: "attached" });
      assert.deepEqual(detailRequests, [sessions[0].id]);
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight - 1000));
      const requestsBeforeScroll = sessionRequests;
      for (let i = 0; i < 28; i++) {
        const before = await page.evaluate(() => { scrollBy(0, 3); return scrollY; });
        await page.waitForTimeout(100);
        assert.ok(Math.abs(await page.evaluate(() => scrollY) - before) <= 1, "polling moved the page during slow scrolling");
      }
      assert.ok(sessionRequests > requestsBeforeScroll, "no session poll occurred during slow scrolling");
      // Force a changed response too: a new screenshot should not jump the page.
      const before = await page.evaluate(() => scrollY);
      const newShot = `new-${width}`;
      addScreenshot(sessions[0], newShot);
      await page.evaluate(() => refresh());
      await firstShots.locator(`a[href$="/files/${newShot}"]`).waitFor({ state: "attached" });
      assert.equal(await firstShots.locator("a").count(), sessions[0].files.length - 1);
      assert.deepEqual(detailRequests, [sessions[0].id, sessions[0].id]);
      assert.ok(Math.abs(await page.evaluate(() => scrollY) - before) <= 1, "changed meeting data moved the page");

      const meeting = sessions[9];
      const card = cards.filter({ has: page.getByRole("link", { name: meeting.meetingName, exact: true }) });
      const toggle = card.getByRole("button", { name: /^Details/ });
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await card.locator("details.screenshots > summary").click();
      const list = card.locator(".screenshot-list");
      await list.waitFor({ state: "visible" });
      const scrollTop = await list.evaluate(el => { el.scrollTop = 160; return el.scrollTop; });
      assert.equal(scrollTop, 160, `fixture must scroll at width ${width}`);
      const nestedShot = `nested-${width}`;
      addScreenshot(meeting, nestedShot);
      await page.evaluate(() => refresh());
      await list.locator(`a[href$="/files/${nestedShot}"]`).waitFor({ state: "attached" });
      assert.equal(await list.locator("a").count(), meeting.files.length - 1);
      assert.deepEqual(detailRequests, [sessions[0].id, sessions[0].id, meeting.id, meeting.id]);
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(await card.locator("details.screenshots").evaluate(el => el.open), true);
      assert.equal(await list.evaluate(el => el.scrollTop), scrollTop, `nested scroll changed at width ${width}`);
    }
    console.log("SCROLL_PASS: slow scrolling across polls, changed data, nested scroll, desktop and mobile");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
