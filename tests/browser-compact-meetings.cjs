const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async () => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let polls = 0, deletes = 0;
    let sessions = [
      { id: 'done', meetingName: 'Completed review', status: 'completed', transcription: { status: 'completed' }, summary: { status: 'completed' } },
      { id: 'saving', meetingName: 'Saving review', status: 'stopping' },
    ].map(s => ({ ...s, botName: 'Assistant', createdAt: '2026-10-27T12:21:08Z', files: [], attempts: [], nameWarning: 'Zoom warning' }));
    await page.route('http://compact.test/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/sessions/done' && route.request().method() === 'DELETE') {
        deletes++; sessions = sessions.filter(s => s.id !== 'done');
        return route.fulfill({ json: {} });
      }
      if (path.startsWith('/api/')) {
        const json = path === '/api/sessions' ? { conflicts: [{ id:'ambiguous-id', folders:2 }], sessions: sessions.map(s => ({ ...s, error: 'Diagnostics revision ' + ++polls })) }
          : path === '/api/sessions/done' ? sessions.find(s => s.id === 'done')
          : path === '/api/sessions/done/transcription' ? { status: 'idle' }
          : path === '/api/plugins' ? { plugins: [] } : path === '/api/schedules' ? { schedules: [] }
          : { botName: 'Assistant', recordingMode: 'audio' };
        return route.fulfill({ json });
      }
      const file = path === '/' ? 'index.html' : path.slice(1);
      return route.fulfill({ body: readFileSync(join(__dirname, '../public', file)), contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://compact.test/');
    const done = page.locator('.meeting-card').filter({ hasText: 'Completed review' });
    const saving = page.locator('.meeting-card').filter({ hasText: 'Saving review' });
    const toggle = done.getByRole('button', { name: /Details/ });
    await toggle.waitFor();
    assert.match(await page.locator('#panel-now').innerText(), /ambiguous-id.*2 folders/);
    assert.equal(await page.locator('.meeting-card').count(), 2);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await done.locator('.meeting-details').isVisible(), false);
    assert.equal(await saving.locator('.meeting-details').isVisible(), false);
    assert.match(await done.locator('.meeting-results').innerText(), /Transcript ready · Summary ready/);
    assert.match(await saving.locator('.meeting-results').innerText(), /No transcript · No summary/);
    assert.equal(await saving.locator('.badge').innerText(), 'Saving and leaving');
    assert.equal(await saving.getByRole('button', { name: 'Delete recording' }).isDisabled(), true);
    assert.equal(await done.getByRole('link', { name: 'Completed review' }).getAttribute('href'), '#meeting/done/recording');
    assert.equal(await done.getByRole('link', { name: 'Transcript ready' }).getAttribute('href'), '#meeting/done/transcription');
    assert.equal(await done.getByRole('link', { name: 'Summary ready' }).getAttribute('href'), '#meeting/done/summary');
    const recoveryWarning = 'Could not save meeting recovery. This meeting is read-only.';
    Object.assign(sessions[0], { status: 'interrupted', recoveryWarning });
    await page.evaluate(() => refresh());
    assert.match(await done.innerText(), /read-only/);
    assert.ok(await done.getByRole('button', { name: 'Delete recording' }).isDisabled());
    await done.getByRole('link', { name: 'Completed review' }).click();
    await page.locator('#meeting-meta').filter({ hasText: 'Assistant' }).waitFor();
    assert.equal(await page.locator('#meeting-error').textContent(), recoveryWarning);
    await page.getByRole('link', { name: 'Back to meetings', exact: true }).click();
    sessions[0].status = 'completed';
    delete sessions[0].recoveryWarning;
    sessions[0].transcription = { status: 'completed', invalidTranscript: true };
    await page.evaluate(() => refresh());
    assert.equal(await done.getByRole('link', { name: 'Transcript unavailable' }).isVisible(), true);
    sessions[0].transcription = { status: 'failed', hasPreviousTranscript: true };
    await page.evaluate(() => refresh());
    assert.match(await done.locator('.meeting-results').innerText(), /Transcription failed · Previous transcript available · Summary ready/);
    sessions[0].transcription = { status: 'completed' };
    await page.evaluate(() => refresh());
    await toggle.click();
    assert.equal(await done.locator('.meeting-details').isVisible(), true);
    assert.doesNotMatch(await done.locator('.meeting-details').innerText(), /Zoom warning/);
    const before = polls;
    await page.waitForTimeout(2300);
    assert.ok(polls > before);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
    assert.equal(await saving.locator('.meeting-details').isVisible(), false);
    await toggle.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.press('Space');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    await page.screenshot({ path: '/tmp/compact-meetings-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1100, height: 1000 });
    await page.screenshot({ path: '/tmp/compact-meetings-desktop.png', fullPage: true });
    await done.getByRole('link', { name: 'Completed review' }).click();
    await page.locator('#meeting-meta').filter({ hasText: 'Assistant' }).waitFor();
    assert.equal(await page.locator('#meeting-error').textContent(), '');
    await page.getByRole('link', { name: 'Back to meetings', exact: true }).click();
    let confirmation;
    page.once('dialog', dialog => { confirmation = dialog.message(); return dialog.dismiss(); });
    await done.getByRole('button', { name: 'Delete recording' }).click();
    assert.equal(deletes, 0);
    assert.match(confirmation, /recording folder.*all other files/);
    assert.match(confirmation, /OCR.*Jira.*drafts/);
    assert.match(confirmation, /Project answer history, webhook delivery records and external copies will remain/);
    page.once('dialog', dialog => dialog.accept());
    await done.getByRole('button', { name: 'Delete recording' }).click();
    await done.waitFor({ state: 'detached' });
    assert.equal(deletes, 1);
    assert.match(await page.locator('#notice').textContent(), /Project history, webhook delivery records and external copies remain/);
    assert.deepEqual(errors, []);
    await page.close();
    const archive = await browser.newPage();
    archive.on('pageerror', e => errors.push(e.message));
    let requests = 0, concurrent = 0, peak = 0, details = 0, unchanged = 0, version = 1, view;
    let refusal = 0, return304 = true, removed = false;
    let active = false, heldDetails;
    const meeting = { id: 'one', meetingName: 'Archive', botName: 'Bot', createdAt: '2026-10-27T12:21:08Z', status: 'completed' };
    await archive.route('http://archive.test/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/sessions') {
        requests++;
        peak = Math.max(peak, ++concurrent);
        view = url.searchParams.get('view');
        await new Promise(resolve => setTimeout(resolve, 120));
        concurrent--;
        const tag = '"version-' + version + '-' + active + '"';
        if (removed) return route.fulfill({ json: { sessions: [] } });
        if (return304 && route.request().headers()['if-none-match'] === tag) {
          unchanged++;
          return route.fulfill({ status: 304, headers: { ETag: tag } });
        }
        const sessions = [{ ...meeting, detailVersion: version }];
        if (active) sessions.push({ ...meeting, id: 'active', meetingName: 'New recording', status: 'recording' });
        return route.fulfill({ headers: { ETag: tag }, json: { sessions } });
      }
      if (url.pathname === '/api/sessions/one') {
        if (route.request().method() === 'DELETE') {
          if (refusal) return route.fulfill({ status: refusal, json: { error: 'Rejected ' + refusal } });
          removed = true;
          return route.fulfill({ json: { status: 'deleted' } });
        }
        details++;
        if (heldDetails) await heldDetails.promise;
        return route.fulfill({ json: { ...meeting, files: [{ id: 'audio-' + version, kind: 'audio', bytes: 42 }] } });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { plugins: [], schedules: [], projects: [] } });
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      return route.fulfill({ body: readFileSync(join(__dirname, '../public', file)), contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await archive.goto('http://archive.test/');
    await archive.evaluate(() => Promise.all([refresh(), refresh(), refresh()]));
    assert.equal(peak, 1);
    assert.equal(view, 'cards');
    assert.equal(details, 0);
    const expand = archive.locator('.meeting-details-toggle');
    await expand.click();
    await archive.locator('a[href$="/files/audio-1"]').waitFor();
    await archive.evaluate(() => refresh());
    assert.equal(details, 1);
    assert.ok(unchanged > 0);
    assert.equal(await archive.locator('#connection').textContent(), 'Connected');
    assert.equal(await archive.locator('a[href$="/files/audio-1"]').isVisible(), true);
    heldDetails = Promise.withResolvers();
    version++;
    try {
      await archive.waitForRequest(req => new URL(req.url()).pathname === '/api/sessions/one');
      active = true;
      await archive.waitForFunction(() => !document.querySelector('#stop').disabled, null, { timeout: 5000 });
      assert.equal(await archive.locator('#active-name').textContent(), 'New recording');
      assert.equal(await archive.locator('a[href$="/files/audio-1"]').isVisible(), true);
    } finally {
      heldDetails.resolve();
      heldDetails = undefined;
      active = false;
    }
    await archive.locator('a[href$="/files/audio-2"]').waitFor();
    await archive.evaluate(() => refresh());
    assert.equal(details, 2);
    await expand.click();
    version++;
    await archive.evaluate(() => refresh());
    assert.equal(details, 2);
    await archive.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const hiddenCount = requests;
    await archive.waitForTimeout(2300);
    assert.equal(requests, hiddenCount);
    const resumed = archive.waitForRequest(req => new URL(req.url()).pathname === '/api/sessions', { timeout: 1000 });
    await archive.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await resumed;
    await archive.evaluate(() => refresh());
    assert.equal(peak, 1);
    await expand.click();
    await archive.locator('a[href$="/files/audio-3"]').waitFor();
    const remove = archive.getByRole('button', { name: 'Delete recording' });
    archive.on('dialog', dialog => dialog.accept());
    for (const status of [200, 304]) {
      return304 = status === 304;
      for (refusal of [409, 503]) {
        await remove.click();
        await archive.locator('#notice').filter({ hasText: 'Rejected ' + refusal }).waitFor();
        const previous = unchanged;
        await archive.evaluate(() => refresh(true));
        assert.equal(unchanged > previous, return304);
        assert.equal(await remove.isEnabled(), true, 'retry after ' + refusal + ' and ' + status);
      }
    }
    refusal = 0;
    await remove.click();
    await remove.waitFor({ state: 'detached' });
    assert(removed);
    assert.deepEqual(errors, []);
    console.log('PASS compact meetings: results, saving, independent details, keyboard, poll/focus persistence, links, delete confirmation, narrow screens');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
