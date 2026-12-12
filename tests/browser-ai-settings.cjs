const assert = require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async()=>{
 const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL});
 const page=await browser.newPage({viewport:{width:1440,height:1050}});page.setDefaultTimeout(5000);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 let state={provider:'zai',providers:{zai:{model:'glm-4.7',effort:'default',configured:false},openai:{model:'gpt-4.1',effort:'default',configured:false}}};
 const keys={},checked=[],compatible=[],compatibleChecks=[];let release,hold=null,failLoad=false,failAction=false;
 let usageModels=[];
 const summarySettings=()=>({...state,providers:{...state.providers,...Object.fromEntries(compatible.map(({id,name,model})=>[id,{name,model,effort:'default',configured:true}]))}});
 await page.route('http://workspace.test/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(path==='/api/schedules/summary-model-efforts'){
   const model=new URL(req.url()).searchParams.get('model');
   return route.fulfill({json:{efforts:model==='gpt-5'?['default','low','medium','high']:model==='glm-4.7'?['default','high']:['default']}});
  }
  if(path==='/api/plugins')return route.fulfill({json:{plugins:[]}});
  if(path==='/api/settings/llm-statistic')return route.fulfill({json:{models:usageModels,trackingInterrupted:false}});
  if(path.startsWith('/api/settings/ai/compatible-models')){
   if(req.method()==='GET')return route.fulfill({json:{models:compatible}});
   if(path.endsWith('/check')){
    compatibleChecks.push({path,...req.postDataJSON()});
    return route.fulfill({json:{valid:true,message:'Connection verified. The model is listed.'}});
   }
   const index=compatible.findIndex(model=>path.endsWith('/'+model.id));
   if(req.method()==='DELETE'){
    if(compatible[index].id===state.provider)return route.fulfill({status:409,json:{error:'Select another summary provider before removing this model.'}});
    compatible.splice(index,1);return route.fulfill({status:204});
   }
   const {name,baseUrl,model,apiKey}=req.postDataJSON();
   const entry={id:index<0?String(compatible.length+1):compatible[index].id,name,baseUrl,model,
    hasApiKey:!!apiKey||(apiKey===''&&compatible[index]?.baseUrl===baseUrl&&compatible[index].hasApiKey)};
   if(index<0)compatible.push(entry);else compatible[index]=entry;
   return route.fulfill({status:index<0?201:200,json:entry});
  }
  if(path.startsWith('/api/settings/ai')){
   if(req.method()==='GET')return failLoad?route.fulfill({status:500,json:{error:'Storage unavailable'}}):route.fulfill({json:summarySettings()});
   if(failAction)return route.fulfill({status:500,json:{error:'Could not save settings'}});
   const input=req.postDataJSON();if(hold){const pending=hold;hold=null;await pending;}
   if(path.endsWith('/check')){checked.push(input.apiKey||keys[input.provider]);return route.fulfill({json:{valid:true,message:'Connection verified.'}});}
   if(path.endsWith('/provider'))state.provider=input.provider;
   else if(req.method()==='DELETE'){delete keys[input.provider];state.providers[input.provider].configured=false;}
   else{if(input.activate!==false)state.provider=input.provider;state.providers[input.provider]={model:input.model,effort:input.effort,configured:!!(input.apiKey||keys[input.provider])};if(input.apiKey)keys[input.provider]=input.apiKey;}
   return route.fulfill({json:summarySettings()});
  }
  if(path==='/api/settings/zoom')return route.fulfill({json:{status:'disconnected',connected:false}});
  if(path==='/api/settings/deepgram')return route.fulfill({json:{configured:false}});
  if(path==='/api/settings/whisper'||path==='/api/settings/gigaam')return route.fulfill({json:{address:'',source:null}});
  if(path==='/api/settings')return route.fulfill({json:{botName:'Notes',recordingMode:'audio'}});
  if(path==='/api/sessions')return route.fulfill({json:{sessions:[]}});
  if (path === '/api/projects') return route.fulfill({json:{projects:[]}});
  if(path==='/api/schedules')return route.fulfill({json:{schedules:[]}});
  return route.fulfill({body:readFileSync(join(__dirname,'../public',path==='/'?'index.html':path.slice(1))),contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html'});
 });
 try{
  await page.goto('http://workspace.test/#settings/ai');
  const provider=page.getByLabel('Summary provider',{exact:true}),openai=page.locator('#ai-openai-form'),zai=page.locator('#ai-zai-form');
  const key=page.getByLabel('OpenAI API key',{exact:true}),model=page.getByLabel('OpenAI model ID',{exact:true});
  const zkey=page.getByLabel('z.ai API key',{exact:true});
  const presets=page.getByLabel('z.ai model',{exact:true});
  await page.waitForFunction(()=>!document.querySelector('#ai-zai-preset').disabled);
  assert.deepEqual(await presets.locator('option').evaluateAll(options=>options.map(option=>option.value)),['','glm-5.4','glm-5.3','glm-5.3-flash','glm-5.3-flashx','glm-5.2','glm-5.1','glm-5','glm-4.7','glm-4.7-flash','glm-4.7-flashx','glm-4.6v-flash','glm-4.6v-flashx']);
  assert.equal(await presets.inputValue(),'glm-4.7');
  const efforts = id => page.locator('#ai-'+id+'-effort option').evaluateAll(options=>options.map(o=>o.value));
  await page.waitForFunction(()=>!document.querySelector('#ai-openai-effort').disabled && !document.querySelector('#ai-zai-effort').disabled);
  assert.deepEqual(await efforts('openai'), ['default']);
  assert.deepEqual(await efforts('zai'), ['default','high']);
  await presets.selectOption('glm-5.2');assert.equal(await page.getByLabel('z.ai model ID',{exact:true}).inputValue(),'glm-5.2');
  await page.getByLabel('z.ai model ID',{exact:true}).fill('my-custom-model');assert.equal(await presets.inputValue(),'');
  await presets.selectOption('glm-5.3-flash');
  await key.fill('draft-secret');await model.fill('gpt-5');await zkey.fill('zai-secret');
  await page.waitForFunction(()=>!document.querySelector('#ai-openai-effort').disabled);
  assert.deepEqual(await efforts('openai'), ['default','low','medium','high']);
  await openai.getByRole('button',{name:'Show key',exact:true}).click();assert.equal(await key.getAttribute('type'),'text');
  await openai.getByRole('button',{name:'Hide key',exact:true}).click();assert.equal(await key.getAttribute('type'),'password');
  failAction=true;await openai.getByRole('button',{name:'Save OpenAI settings',exact:true}).click();await page.locator('#ai-openai-feedback').filter({hasText:'Could not save settings'}).waitFor();assert.equal(await key.inputValue(),'draft-secret');failAction=false;
  await openai.getByRole('button',{name:'Check connection',exact:true}).click();await page.locator('#ai-openai-feedback').filter({hasText:'Entered key: Connection verified.'}).waitFor();assert.equal(keys.openai,undefined);
  hold=new Promise(r=>release=r);await openai.getByRole('button',{name:'Save OpenAI settings',exact:true}).click();assert.equal(await provider.isDisabled(),true);release();
  await page.locator('#ai-openai-feedback').filter({hasText:'Settings saved.'}).waitFor();assert.equal(await key.inputValue(),'');assert.equal(await zkey.inputValue(),'zai-secret');assert.equal(state.provider,'zai');
  await openai.getByRole('button',{name:'Check connection',exact:true}).click();await page.locator('#ai-openai-feedback').filter({hasText:'Saved key: Connection verified.'}).waitFor();assert.deepEqual(checked,['draft-secret','draft-secret']);
  await zai.getByRole('button',{name:'Save z.ai settings',exact:true}).click();await page.locator('#ai-zai-feedback').filter({hasText:'Settings saved.'}).waitFor();
  assert.equal(state.providers.openai.configured,true);assert.equal(state.providers.zai.configured,true);
  await model.fill('unsaved-model');await zkey.fill('unsaved-other-key');
  await provider.selectOption('openai');await page.getByRole('button',{name:'Apply provider',exact:true}).click();await page.locator('#ai-feedback').filter({hasText:'Summary provider updated.'}).waitFor();
  assert.equal(state.provider,'openai');assert.equal(state.providers.openai.model,'gpt-5');assert.equal(await model.inputValue(),'unsaved-model');assert.equal(await zkey.inputValue(),'unsaved-other-key');
  await provider.selectOption('zai');await page.getByRole('button',{name:'Apply provider',exact:true}).click();await page.locator('#ai-active').filter({hasText:'Active summary provider: z.ai.'}).waitFor();
  await page.reload();await page.waitForFunction(()=>!document.querySelector('#ai-provider').disabled);
  assert.equal(await provider.inputValue(),'zai');assert.equal(await key.inputValue(),'');assert.equal(await zkey.inputValue(),'');assert.equal(await model.inputValue(),'gpt-5');
  await openai.getByRole('button',{name:'Remove key',exact:true}).click();await page.locator('#ai-openai-feedback').filter({hasText:'API key removed.'}).waitFor();assert.equal(state.providers.zai.configured,true);assert.equal(state.provider,'zai');
  const custom=page.getByRole('region',{name:'OpenAI-compatible models',exact:true});
  const add=custom.getByRole('button',{name:'Add model',exact:true});
  const displayName=custom.getByLabel('Display name',{exact:true});
  const apiKey=custom.getByLabel('API key (optional)',{exact:true});
  const check=custom.getByRole('button',{name:'Check connection',exact:true});
  const save=custom.getByRole('button',{name:'Save model',exact:true});
  for (const [name,url,id,secret] of [
   ['Local Gemma','http://ollama:11434/v1','gemma4:12b',''],
   ['Office Gemma','https://gateway.test/v1','detmir-gpt','compatible-test-key'],
  ]){
   await add.click();
   await custom.getByLabel('Base URL',{exact:true}).fill(url);
   await custom.getByLabel('Model ID',{exact:true}).fill(id);
   await apiKey.fill(secret);
   await check.click();
   await custom.getByRole('status').filter({hasText:'Connection verified. The model is listed.'}).waitFor();
   assert.equal(await apiKey.inputValue(),secret);
   assert.equal(compatible.some(entry=>entry.name===name),false);
   await displayName.fill(name);
   await save.click();
   await custom.getByRole('heading',{name,exact:true}).waitFor();
  }
  await provider.selectOption({label:'Office Gemma'});
  await page.getByRole('button',{name:'Apply provider',exact:true}).click();
  await page.locator('#ai-active').filter({hasText:'Active summary provider: Office Gemma.'}).waitFor();
  await page.reload();
  await page.locator('#ai-active').filter({hasText:'Active summary provider: Office Gemma.'}).waitFor();
  assert.equal(await provider.inputValue(),'2');
  const office=custom.getByRole('listitem').filter({hasText:'Office Gemma'});
  await office.getByRole('button',{name:'Edit',exact:true}).click();
  assert.equal(await apiKey.inputValue(),'');
  assert.equal(await apiKey.getAttribute('type'),'password');
  await check.click();
  await custom.getByRole('status').filter({hasText:'Connection verified. The model is listed.'}).waitFor();
  assert.deepEqual(compatibleChecks,[
   {path:'/api/settings/ai/compatible-models/check',baseUrl:'http://ollama:11434/v1',model:'gemma4:12b',apiKey:''},
   {path:'/api/settings/ai/compatible-models/check',baseUrl:'https://gateway.test/v1',model:'detmir-gpt',apiKey:'compatible-test-key'},
   {path:'/api/settings/ai/compatible-models/2/check',baseUrl:'https://gateway.test/v1',model:'detmir-gpt',apiKey:''},
  ]);
  await displayName.fill('Office model');
  await save.click();
  await custom.getByRole('heading',{name:'Office model',exact:true}).waitFor();
  await custom.getByRole('listitem').filter({hasText:'Office model'}).getByText('API key saved',{exact:true}).waitFor();
  await page.locator('#ai-active').filter({hasText:'Active summary provider: Office model.'}).waitFor();
  await provider.selectOption('zai');
  await page.getByRole('button',{name:'Apply provider',exact:true}).click();
  await page.locator('#ai-active').filter({hasText:'Active summary provider: z.ai.'}).waitFor();
  await page.locator('#ai-settings').screenshot({path:'/tmp/ai-providers-desktop.png'});
  await page.setViewportSize({width:390,height:844});await page.locator('#ai-settings').screenshot({path:'/tmp/ai-providers-mobile.png'});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  page.once('dialog',dialog=>dialog.accept());
  await custom.getByRole('listitem').filter({hasText:'Office model'}).getByRole('button',{name:'Remove',exact:true}).click();
  await custom.getByRole('heading',{name:'Office model',exact:true}).waitFor({state:'detached'});
  assert.equal(await custom.getByRole('listitem').count(),1);
  assert.deepEqual(await provider.locator('option').allTextContents(),['OpenAI','z.ai','Local Gemma']);
  failLoad=true;await page.reload();await page.locator('#ai-feedback').filter({hasText:'Storage unavailable'}).waitFor();assert.equal(await provider.isDisabled(),true);
  failLoad=false;await page.locator('#ai-reload').click();await page.waitForFunction(()=>!document.querySelector('#ai-provider').disabled);assert.equal(await provider.inputValue(),'zai');assert.deepEqual(errors,[]);
  await page.getByRole('link',{name:'LLM Statistic',exact:true}).click();
  await page.getByText('No LLM usage recorded yet.',{exact:true}).waitFor();
  usageModels=[
   {name:'OpenAI',model:'gpt-4.1',inputTokens:1200,outputTokens:300,requests:2,incompleteUsage:0},
   {name:'Local Gemma',model:'gemma4:12b',inputTokens:80,outputTokens:20,requests:2,incompleteUsage:1},
  ];
  await page.reload();
  const statistic=page.getByRole('region',{name:'LLM Statistic',exact:true});
  await statistic.getByRole('row').filter({hasText:'Local Gemma'}).getByRole('cell',{name:'100',exact:true}).waitFor();
  await statistic.getByText('1,600',{exact:true}).waitFor();
  await statistic.getByText('1 response reported incomplete token usage.').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  console.log('AI_SETTINGS_UI_PASS: built-in providers, independent named compatible models, persistence, secret masking, editing, removing, mobile');
 }catch(error){await page.screenshot({path:'/tmp/ai-providers-failure.png',fullPage:true});throw error;}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1)});
