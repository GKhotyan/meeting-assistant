const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/app/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let failStart = false;
  const legacySettings = { botName: 'Workspace bot', recordingMode: 'video' };
  const recordingSettingsRequests = [];
  const savedSchedules = [
    { id: 'planning', revision: 'planning-v1', name: 'Weekly planning', meetingUrl: 'https://zoom.us/j/12345678901',
      projectId: 'product', botName: 'Planning bot', recordingMode: 'video', enabled: false,
      automation: { enabled: true, steps: [{ id: 'core:deepgram' }, { id: 'core:summary' }] },
      weekdays: [1], time: '10:00', timeZone: 'Europe/Moscow' },
    { id: 'design', revision: 'design-v1', name: 'Design sync', meetingUrl: 'https://zoom.us/j/12345678902',
      recordingMode: 'audio', enabled: true, weekdays: [2], time: '10:00', timeZone: 'Europe/Moscow' },
  ];
  let sessions = [
    { id:'daily', meetingName:'Product standup', botName:'Workspace bot', status:'completed', createdAt:'2026-10-28T07:00:00Z', endedAt:'2026-10-28T07:30:00Z', files:[{id:'audio',kind:'audio',bytes:1048576}] },
    { id:'review', meetingName:'Design review', botName:'Workspace bot', status:'completed', createdAt:'2026-10-27T12:00:00Z', endedAt:'2026-10-27T13:00:00Z', files:[] }
  ];
  await page.route('http://workspace.test/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/plugins') return route.fulfill({json:{plugins:[]}});
    if (path === '/api/settings/zoom') return route.fulfill({json:{status:'disconnected',connected:false}});
    if (path === '/api/settings/ai') return route.fulfill({json:{provider:'zai',providers:{zai:{model:'glm-4.7',effort:'default',configured:false},openai:{model:'gpt-4.1',effort:'default',configured:false}}}});
    if (path === '/api/settings/ai/compatible-models') return route.fulfill({json:{models:[]}});
    if (path === '/api/settings/deepgram') return route.fulfill({json:{configured:false}});
    if (path === '/api/settings/whisper' || path === '/api/settings/gigaam') return route.fulfill({json:{address:'',source:null}});
    if (path === '/api/settings') {
      recordingSettingsRequests.push(request.method());
      return route.fulfill({json:legacySettings});
    }
    if (path === '/api/schedules/summary-model-efforts') {
      const model = new URL(request.url()).searchParams.get('model');
      return route.fulfill({ json: { efforts: model === 'glm-4.7' ? ['default', 'high'] : ['default'] } });
    }
    if (path === '/api/schedules/automation-steps') return route.fulfill({json:{steps:[
      { id: 'core:deepgram', title: 'Deepgram transcription' }, { id: 'core:summary', title: 'Generate summary' },
    ]}});
    if (path === '/api/projects') return route.fulfill({json:{projects:[{id:'product',name:'Product'}]}});
    if (path === '/api/schedules') return route.fulfill({json:{schedules:savedSchedules}});
    if (path === '/api/recording-space') return route.fulfill({ json: { availableBytes: 2 * 1024 ** 3, minimumStartBytes: 256 * 1024 ** 2 } });
    if (path === '/api/sessions') {
      if (request.method() === 'POST') {
        const { scheduleRevision, ...input } = request.postDataJSON();
        const rule = savedSchedules.find(rule => rule.id === input.scheduleId);
        if (input.scheduleId && scheduleRevision !== rule?.revision)
          return route.fulfill({status:412,json:{error:'The schedule or Zoom link changed. Select the schedule again before starting.'}});
        if (failStart) return route.fulfill({status:409,json:{error:'A meeting is already active.'}});
        sessions.unshift({id:'active', ...input, meetingName:rule?.name, status:'joining',createdAt:new Date().toISOString(),files:[]});
      }
      return route.fulfill({json:{sessions}});
    }
    if (path.endsWith('/stop')) {sessions[0].status='completed'; return route.fulfill({json:{}});}
    return route.fulfill({body:readFileSync(require('node:path').join(__dirname,'../public',path==='/'?'index.html':path.slice(1))),contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html'});
  });
  try {
    await page.goto('http://workspace.test');
    await page.getByRole('tab',{name:'Meetings',exact:true}).waitFor({timeout:3000});
    await page.getByText('Product standup',{exact:true}).waitFor();
    await page.getByRole('searchbox').fill('design');
    assert.equal(await page.locator('#sessions article').count(),1);
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('#sessions article').count(),1);
    await page.getByRole('searchbox').fill('no-match');
    await page.getByText('No matching meetings',{exact:true}).waitFor();
    await page.getByRole('searchbox').fill('');
    await page.getByRole('button',{name:'Record a meeting',exact:true}).click();
    const dialog = page.getByRole('dialog',{name:'Record a meeting'});
    const mode = dialog.getByLabel('Recording mode');
    await mode.waitFor({timeout:3000});
    assert.equal(await mode.inputValue(),'audio');
    const bot = dialog.getByLabel('Bot name');
    await bot.waitFor({timeout:3000});
    assert.equal(await bot.inputValue(),'Assistant');
    assert.equal(await dialog.getByLabel('Meeting name').count(),0);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#record-dialog').isVisible(),false);
    assert.equal(await page.getByRole('button',{name:'Record a meeting',exact:true}).evaluate(e=>e===document.activeElement),true);
    await page.getByRole('tab',{name:'Schedule',exact:true}).click();
    await page.getByRole('button',{name:'Add meeting',exact:true}).click();
    await page.locator('#schedule-name').fill('Keep this draft');
    assert.equal(await page.locator('#schedule-mode').inputValue(),'video');
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('#schedule-name').inputValue(),'Keep this draft');
    await page.getByRole('tab',{name:'Meetings',exact:true}).click();
    await page.screenshot({path:(process.env.OUTPUT_DIR || '/tmp') + '/workspace-desktop.png',fullPage:true});
    await page.getByRole('button',{name:'Record a meeting',exact:true}).click();
    const planning = dialog.getByRole('button',{name:'Weekly planning',exact:true});
    const design = dialog.getByRole('button',{name:'Design sync',exact:true});
    await planning.click({timeout:3000});
    assert.equal(await planning.getAttribute('aria-pressed'),'true');
    const automation = dialog.locator('#record-preset-automation');
    await automation.filter({hasText:'Automation: Deepgram transcription → Generate summary'}).waitFor();
    assert.equal(await bot.inputValue(),'Planning bot');
    assert.equal(await page.locator('#meetingUrl').inputValue(),'https://zoom.us/j/12345678901');
    assert.equal(await page.locator('#record-project').inputValue(),'product');
    assert.equal(await mode.inputValue(),'video');
    await design.press('Enter');
    assert.equal(await planning.getAttribute('aria-pressed'),'false');
    assert.equal(await design.getAttribute('aria-pressed'),'true');
    assert.equal(await automation.textContent(),'Automation: Off');
    assert.equal(await bot.inputValue(),'Assistant');
    assert.equal(await page.locator('#meetingUrl').inputValue(),'https://zoom.us/j/12345678902');
    assert.equal(await page.locator('#record-project').inputValue(),'');
    assert.equal(await mode.inputValue(),'audio');
    await page.locator('#meetingUrl').fill('https://zoom.us/j/12345678903');
    assert.equal(await design.getAttribute('aria-pressed'),'false');
    assert.equal(await automation.isVisible(),false);
    await planning.click();
    savedSchedules[0].revision = 'planning-v2';
    await page.getByRole('button',{name:'Join and record',exact:true}).click();
    await dialog.locator('#record-preset-feedback').filter({hasText:'The selected schedule changed'}).waitFor();
    assert.equal(await planning.getAttribute('aria-pressed'),'false');
    assert.equal(sessions.length,2);
    await planning.click();
    await bot.fill('One-off assistant');
    await mode.selectOption('screenshots');
    assert.equal(await planning.getAttribute('aria-pressed'),'true');
    assert.equal(sessions.length,2);
    failStart = true;
    await page.getByRole('button',{name:'Join and record',exact:true}).click();
    await page.locator('#record-notice').filter({hasText:'A meeting is already active.'}).waitFor({timeout:3000});
    failStart = false;
    await page.getByRole('button',{name:'Join and record',exact:true}).click();
    await page.locator('#active-session').waitFor();
    assert.equal(sessions[0].botName,'One-off assistant');
    assert.equal(sessions[0].recordingMode,'screenshots');
    assert.equal(sessions[0].meetingName,'Weekly planning');
    assert.equal(sessions[0].meetingUrl,'https://zoom.us/j/12345678901');
    assert.equal(sessions[0].projectId,'product');
    assert.equal(sessions[0].scheduleId,'planning');
    assert.deepEqual(recordingSettingsRequests,[]);
    const settings = page.getByRole('tab',{name:'Settings',exact:true});
    const sections = page.getByRole('navigation', { name: 'Settings sections' });
    await settings.click();
    await sections.waitFor();
    assert.equal(await settings.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await sections.getByRole('link').allTextContents(),
      ['Plugins', 'Zoom account', 'Transcription models', 'AI models', 'LLM Statistic', 'Storage']);
    await sections.getByRole('link', { name: 'Transcription models' }).click();
    await page.locator('#gigaam-form').waitFor();
    assert.equal(await page.locator('#whisper-form').isVisible(), true);
    assert.equal(await page.locator('#deepgram-form').isVisible(), true);
    assert.equal(await page.locator('#zoom-form').isVisible(), false);
    assert.equal(await page.locator('#plugins-catalog').isVisible(), false);
    assert.equal(await page.locator('#ai-settings').isVisible(), false);
    await sections.getByRole('link', { name: 'AI models' }).click();
    await page.locator('#ai-settings').waitFor();
    await page.goBack();
    await page.locator('#deepgram-form').waitFor();
    assert.equal(await sections.getByRole('link', { name: 'Transcription models' }).getAttribute('aria-current'), 'page');
    await settings.click();
    assert.equal(await settings.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#deepgram-form').isVisible(), true);
    assert.equal(await page.getByRole('heading',{name:'Recording preferences'}).count(),0);
    assert.equal(await page.locator('#stop').isVisible(),true);
    await page.getByRole('tab',{name:'Meetings',exact:true}).click();
    await page.getByRole('searchbox').fill('no-match');
    assert.equal(await page.locator('#stop').isEnabled(),true);
    await page.locator('#stop').click();
    await page.waitForFunction(()=>document.getElementById('active-session').hidden);
    await page.getByRole('searchbox').fill('');
    await page.setViewportSize({width:390,height:844});
    await page.goto('http://workspace.test/#settings/zoom');
    await page.locator('#zoom-form').waitFor();
    assert.equal(await settings.getAttribute('aria-expanded'), 'true');
    assert.equal(await sections.getByRole('link', { name: 'Zoom account' }).getAttribute('aria-current'), 'page');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await settings.focus();
    await page.keyboard.press('Tab');
    assert.equal(await sections.getByRole('link', { name: 'Plugins' }).evaluate(link => link === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await settings.getAttribute('aria-expanded'), 'false');
    assert.equal(await settings.evaluate(button => button === document.activeElement), true);
    await page.getByRole('tab',{name:'Meetings',exact:true}).click();
    await page.screenshot({path:(process.env.OUTPUT_DIR || '/tmp') + '/workspace-mobile.png',fullPage:true});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await page.getByRole('button',{name:'Record a meeting',exact:true}).click();
    await planning.waitFor();
    assert.equal(await mode.inputValue(),'audio');
    assert.equal(await bot.inputValue(),'Assistant');
    assert.equal(await dialog.evaluate(element =>
      element.getBoundingClientRect().right > innerWidth || element.scrollWidth > element.clientWidth),false);
    await page.keyboard.press('Escape');
    assert.deepEqual(errors,[]);
    console.log('WORKSPACE_PASS: navigation, search/polling, keyboard drawer, schedule presets, settings, start/stop, mobile');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
