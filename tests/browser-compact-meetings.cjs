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
    assert.match(confirmation, /recording folder.*Meeting Analyzer/);
    assert.match(confirmation, /OCR.*Jira.*drafts/);
    assert.match(confirmation, /Project answer history, webhook delivery records and external copies will remain/);
    page.once('dialog', dialog => dialog.accept());
    await done.getByRole('button', { name: 'Delete recording' }).click();
    await done.waitFor({ state: 'detached' });
    assert.equal(deletes, 1);
    assert.match(await page.locator('#notice').textContent(), /Project history, webhook delivery records and external copies remain/);
    assert.deepEqual(errors, []);
    console.log('PASS compact meetings: results, saving, independent details, keyboard, poll/focus persistence, links, delete confirmation, narrow screens');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
