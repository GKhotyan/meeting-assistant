const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async()=>{
 const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL});
 const page=await browser.newPage({viewport:{width:1440,height:1050}});page.setDefaultTimeout(6000);
 const errors=[];let slowGet=0;page.on('pageerror',e=>errors.push(e.message));
 const session={id:'daily',meetingName:'Product standup',botName:'Notes',status:'completed',createdAt:'2026-11-17T08:00:00Z',files:[{id:'audio',name:'audio.webm',kind:'audio',status:'ready',bytes:80044}]};
 let state={status:'idle'}, submissions=[], fail=false, delayGet=null, release;
 let gigaamSaved='', gigaamEnvironment='';
 const gigaamChecks=[];
 const preferences = {
  deepgram:{language:'en',diarize:true}, whisper:{language:'auto',diarize:false}, gigaam:{language:'ru',diarize:false}
 };
 const destinations=()=>session.files.filter(file=>file.kind==='audio'&&file.status==='ready')
  .flatMap(file=>Object.entries(preferences).map(([provider, options])=>({
   provider,audioFileId:file.id,endpoint:'https://fixture.invalid',
   formVersion:file.id==='audio'?provider:provider+':'+file.id, ...options
  })));

 const transcript={audioFileId:'audio',audioFile:'audio.webm',language:'ru',diarize:true,model:'nova-3',createdAt:'2026-11-17T09:00:00Z',text:'Привет <script>команда</script>',segments:[{start:1.2,end:3,text:'Привет <script>команда</script>',speaker:0}]};
 const wav=Buffer.alloc(80044);wav.write('RIFF');wav.writeUInt32LE(80036,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(80000,40);
 await page.route('http://workspace.test/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(path==='/api/plugins')return route.fulfill({json:{plugins:[]}});
  if(path.endsWith('/summary'))return route.fulfill({json:{status:'idle',stale:false}});
  if(path==='/api/settings/zoom')return route.fulfill({json:{status:'disconnected',connected:false}});
    if (path === '/api/settings/ai') return route.fulfill({json:{provider:'zai',providers:{zai:{model:'glm-4.7',effort:'default',configured:false},openai:{model:'gpt-4.1',effort:'default',configured:false}}}});
  if(path==='/api/providers')return route.fulfill({json:{stt:[
   {id:'deepgram',name:'Deepgram',model:'nova-3',configured:true,languages:['ru','en','multi'],capabilities:['batch','timestamps','diarization']},
   {id:'whisper',name:'Whisper (local)',model:'large-v3-turbo',configured:true,languages:['ru'],capabilities:['batch','timestamps']},
   {id:'gigaam',name:'GigaAM-v3 (local)',model:'gigaam-v3-e2e-rnnt',configured:!!(gigaamSaved||gigaamEnvironment),languages:['ru'],capabilities:['batch','timestamps']}
  ]}});
  if(path==='/api/settings/whisper/check')return route.fulfill({json:{configured:true,ready:false,message:'Whisper is unavailable.'}});
  if(path==='/api/settings/whisper')return route.fulfill({json:{address:'',source:null}});
  if(path==='/api/settings/gigaam/check'){
   gigaamChecks.push(req.postDataJSON());
   return route.fulfill({json:{configured:true,ready:true,message:'Local GigaAM-v3 is ready.'}});
  }
  if(path==='/api/settings/gigaam'){
   if(req.method()==='PUT')gigaamSaved=req.postDataJSON().address;
   if(req.method()==='DELETE')gigaamSaved='';
   return route.fulfill({json:{address:gigaamSaved||gigaamEnvironment,source:gigaamSaved?'saved':gigaamEnvironment?'environment':null}});
  }
  if(path==='/api/settings/deepgram')return route.fulfill({json:{configured:true}});
  if(path==='/api/settings')return route.fulfill({json:{botName:'Notes',recordingMode:'audio'}});
  if (path === '/api/projects') return route.fulfill({json:{projects:[]}});
  if(path==='/api/schedules')return route.fulfill({json:{schedules:[]}});
  if(path==='/api/sessions')return route.fulfill({json:{sessions:[{...session,transcription:{status:state.status}}]}});
  if(path==='/api/sessions/daily'){if(slowGet)await new Promise(resolve=>setTimeout(resolve,slowGet));return route.fulfill({json:session});}
  if(path==='/api/sessions/daily/transcription'){
   if(req.method()==='POST'){
    submissions.push(req.postDataJSON());
    if(fail)return route.fulfill({status:409,json:{error:'Another transcription is already in progress.'}});
    state={status:'processing',options:{...req.postDataJSON(),...preferences[req.postDataJSON().provider]},...(state.transcript?{transcript:state.transcript}:{})};
   }else if(delayGet){const pending=delayGet;delayGet=null;const snapshot=state;await pending;return route.fulfill({json:snapshot});}
   return route.fulfill({status:req.method()==='POST'?202:200,json:{...state,destinations:destinations()}});
  }
  if(path.includes('/files/'))return route.fulfill({body:wav,contentType:'audio/wav'});
  return route.fulfill({body:readFileSync(join(__dirname,'../public',path==='/'?'index.html':path.slice(1))),contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html'});
 });
 try {
  await page.goto('http://workspace.test');
  await page.getByRole('link',{name:'Product standup',exact:true}).click();
  await page.getByRole('tab',{name:'Recording',exact:true}).waitFor();
  assert.equal(submissions.length,0);
  await page.getByRole('tab',{name:'Transcription',exact:true}).click();
  await page.locator('#transcription-configuration').filter({hasText:'Language: English · Speaker diarization: Enabled'}).waitFor();
  assert.equal(await page.locator('#transcription-language, #transcription-diarize').count(),0);
  assert.equal(await page.locator('#transcription-file').isHidden(),true);
  assert.equal(await page.locator('#transcription-file').inputValue(),'audio');
  const action = await page.locator('#transcription-submit').boundingBox();
  const status = await page.locator('#transcription-status').boundingBox();
  assert.ok(status.x >= action.x + action.width && status.y >= action.y && status.y < action.y + action.height);
  await page.getByLabel('Provider',{exact:true}).selectOption('whisper');
  assert.equal(await page.locator('#transcription-configuration').textContent(),'Language: Auto-detect');
  await page.evaluate(()=>MeetingView.refresh());
  assert.equal(await page.getByLabel('Provider',{exact:true}).inputValue(),'whisper');
  await page.getByLabel('Provider',{exact:true}).selectOption('deepgram');
  await page.getByRole('button',{name:'Get transcription',exact:true}).click();
  await page.getByText('Transcribing audio…',{exact:true}).waitFor();
  assert.deepEqual(submissions,[{formVersion:'deepgram',provider:'deepgram',audioFileId:'audio'}]);
  assert.equal(await page.getByLabel('Provider',{exact:true}).isDisabled(),true);
  await page.getByRole('link',{name:'Back to meetings',exact:true}).click();
  state={status:'completed',transcript};
  await page.evaluate(()=>refresh());
  await page.getByRole('link',{name:'Transcript ready',exact:true}).click();
  await page.locator('.transcript-segment').getByText('Привет <script>команда</script>',{exact:true}).waitFor();
  await page.getByText('Speaker 1',{exact:true}).waitFor();
  assert.match(await page.locator('#transcript-result').innerText(),/Language: Russian · Speaker diarization: Enabled/);
  assert.match(await page.locator('#transcription-configuration').textContent(),/Language: English/);
  await page.waitForFunction(()=>document.querySelector('#meeting-audio').readyState>=1);
  await page.getByRole('button',{name:'Play from 00:01',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#meeting-audio').currentTime>=1.1);
  const before=await page.locator('#meeting-audio').evaluate(e=>e.currentTime);
  await page.evaluate(()=>MeetingView.refresh());
  assert.ok(await page.locator('#meeting-audio').evaluate(e=>e.currentTime)>=before);
  await page.screenshot({path:'/tmp/transcription-desktop.png',fullPage:true});
  slowGet=2300;
  await page.reload();
  await page.getByText('Speaker 1',{exact:true}).waitFor();
  slowGet=0;
  assert.match(page.url(),/#meeting\/daily\/transcription$/);
  session.files.push({id:'second',name:'second.webm',kind:'audio',status:'ready',bytes:80044});
  await page.evaluate(()=>MeetingView.refresh());
  await page.getByLabel('Audio file',{exact:true}).selectOption('second');
  await page.evaluate(()=>MeetingView.refresh());
  assert.match(await page.locator('#meeting-audio').getAttribute('src'),/files\/second/);
  state = { ...state, options: { audioFileId:'second', provider:'deepgram', ...preferences.deepgram } };
  await page.reload();
  await page.getByLabel('Audio file',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('Audio file',{exact:true}).inputValue(),'second');
  fail=true;
  await page.getByRole('button',{name:'Transcribe again',exact:true}).click();
  await page.locator('#transcription-feedback').filter({hasText:'Another transcription'}).waitFor();
  assert.deepEqual(submissions.at(-1),{formVersion:'deepgram:second',provider:'deepgram',audioFileId:'second'});
  assert.equal(await page.locator('.transcript-segment').getByText('Привет <script>команда</script>',{exact:true}).isVisible(),true);
  fail=false;state={status:'failed',error:'Deepgram did not accept the API key.',transcript};
  await page.evaluate(()=>MeetingView.refresh());
  await page.locator('#transcription-status').filter({hasText:'Deepgram did not accept'}).waitFor();
  await page.getByRole('button',{name:'Retry transcription',exact:true}).click();
  await page.getByText('Transcribing audio…',{exact:true}).waitFor();
  assert.deepEqual(submissions.at(-1),{formVersion:'deepgram:second',provider:'deepgram',audioFileId:'second'});
  state={status:'completed',transcript};await page.evaluate(()=>MeetingView.refresh());
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.screenshot({path:'/tmp/transcription-mobile.png',fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.evaluate(()=>{
   const audio=document.getElementById('meeting-audio');
   Object.defineProperty(audio,'readyState',{get:()=>0,configurable:true});
   document.querySelector('.timestamp').click();
   MeetingView.close();location.hash='#settings';
   delete audio.readyState;
  });
  await page.getByRole('tab',{name:'Settings',exact:true}).click();
  await page.getByRole('tab',{name:'Meetings',exact:true}).click();
  await page.getByRole('link',{name:'Transcript ready',exact:true}).click();
  await page.waitForFunction(()=>document.getElementById('meeting-audio').readyState>=1);
  assert.ok(await page.locator('#meeting-audio').evaluate(audio=>audio.currentTime)<0.5,'pending seek must not leak across navigation');
  assert.equal(await page.locator('#meeting-audio').evaluate(audio=>audio.paused),true);
  delayGet=new Promise(resolve=>{release=resolve;});
  const pending=page.evaluate(()=>MeetingView.refresh());
  await page.getByRole('tab',{name:'Settings',exact:true}).click();release();await pending;
  assert.equal(await page.locator('#panel-meeting').isVisible(),false);
  await page.getByRole('tab',{name:'Meetings',exact:true}).click();
  await page.getByRole('link',{name:'Product standup',exact:true}).click();
  await page.goBack();
  assert.equal(await page.locator('#panel-now').isVisible(),true);

  await page.getByRole('link',{name:'Transcript ready',exact:true}).click();
  await page.getByLabel('Provider',{exact:true}).selectOption({label:'GigaAM-v3 (local)'});
  await page.getByText('Set the GigaAM-v3 server URL in Settings to transcribe this meeting.',{exact:true}).waitFor();
  assert.equal(await page.locator('#transcription-submit').isDisabled(),true);
  const settingsLink=page.getByRole('link',{name:'Configure GigaAM-v3 in Settings',exact:true});
  await settingsLink.click();
  assert.match(page.url(),/#settings\/gigaam$/);
  const gigaam=page.getByRole('form',{name:'GigaAM-v3 (local)',exact:true});
  const gigaamAddress=gigaam.getByLabel('GigaAM-v3 server URL',{exact:true});
  const whisperAddress=page.getByLabel('Whisper server URL',{exact:true});
  await gigaam.getByText('No server address configured.',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await gigaamAddress.fill('http://localhost:9876');
  await gigaam.locator('#gigaam-loopback').waitFor();
  assert.equal(await gigaamAddress.getAttribute('aria-describedby'),'gigaam-help gigaam-loopback');
  await gigaam.getByRole('button',{name:'Use Docker Desktop address'}).click();
  assert.equal(await gigaamAddress.inputValue(),'http://host.docker.internal:9876');
  assert.equal(await gigaamAddress.getAttribute('aria-describedby'),'gigaam-help');
  await gigaam.getByRole('button',{name:'Check connection'}).click();
  await gigaam.getByText('Local GigaAM-v3 is ready.',{exact:true}).waitFor();
  assert.deepEqual(gigaamChecks,[{address:'http://host.docker.internal:9876'}]);
  assert.equal(gigaamSaved,'');
  assert.equal(await whisperAddress.inputValue(),'');
  await gigaamAddress.press('Enter');
  await gigaam.getByText('Address saved.',{exact:true}).waitFor();
  assert.equal(gigaamSaved,'http://host.docker.internal:9876');
  await page.reload();
  await gigaam.getByText('Using the saved address.',{exact:true}).waitFor();
  assert.equal(await gigaamAddress.inputValue(),gigaamSaved);
  gigaamEnvironment='http://localhost:9876';
  await gigaam.getByRole('button',{name:'Reset address'}).click();
  await gigaam.getByText('Using the installation address from GIGAAM_SERVER_URL.',{exact:true}).waitFor();
  assert.equal(await gigaamAddress.inputValue(),gigaamEnvironment);
  assert.equal(await whisperAddress.inputValue(),'');

  await page.goBack();
  await page.getByLabel('Provider',{exact:true}).selectOption('gigaam');
  assert.equal(await page.locator('#transcription-configuration').textContent(),'Language: Russian');
  await page.getByRole('button',{name:'Transcribe again',exact:true}).click();
  await page.getByText('Transcribing audio…',{exact:true}).waitFor();
  assert.deepEqual(submissions.at(-1),{formVersion:'gigaam',provider:'gigaam',audioFileId:'audio'});
  state={status:'completed',options:state.options,transcript:{
   ...transcript,provider:'gigaam',model:'gigaam-v3-e2e-rnnt',diarize:false,
   segments:[{start:1.2,end:3,text:transcript.text}],
  }};
  await page.reload();
  await page.getByRole('button',{name:'Play from 00:01',exact:true}).waitFor();
  assert.equal(await page.getByLabel('Provider',{exact:true}).inputValue(),'gigaam');
  assert.match(await page.locator('#transcript-result').innerText(),/gigaam-v3-e2e-rnnt/);
  assert.equal(await page.getByText('Speaker 1',{exact:true}).count(),0);
  // A file that has yet to finalize and a screen recording are both ineligible.
  const sentBeforeNoAudio = submissions.length;
  session.files = [
   {id:'pending',name:'audio.partial.webm',kind:'audio',status:'pending',bytes:80044},
   {id:'screen',name:'screen.mp4',kind:'screen',status:'ready',bytes:80044},
  ];
  await page.evaluate(()=>MeetingView.refresh());
  await page.getByText('No finalized audio file is available for transcription.',{exact:true}).waitFor();
  assert.equal(await page.locator('#transcription-file').isHidden(),true);
  assert.equal(await page.locator('#transcription-submit').isDisabled(),true);
  assert.equal(await page.getByRole('button',{name:'Play from 00:01',exact:true}).isDisabled(),true);
  assert.equal(await page.locator('.transcript-segment').getByText(transcript.text,{exact:true}).isVisible(),true);
  state = {status:'idle'};
  await page.evaluate(()=>MeetingView.refresh());
  assert.equal(await page.getByRole('button',{name:'Get transcription',exact:true}).isDisabled(),true);
  assert.equal(await page.locator('#transcript-result').isHidden(),true);
  assert.equal(submissions.length,sentBeforeNoAudio);
  assert.deepEqual(errors,[]);
  console.log('TRANSCRIPTION_UI_PASS: navigation, no automatic uploads, options, background, result, seek, retry, reload/back, stale response, mobile, GigaAM settings and transcription');
 }catch(error){console.error('Page errors:',errors);await page.screenshot({path:'/tmp/transcription-failure.png',fullPage:true});console.error(await page.locator('#panel-meeting').innerText());throw error;}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
