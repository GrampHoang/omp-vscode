import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
let pw;
try { pw = require(process.env.OMP_PLAYWRIGHT_MODULE || 'playwright-core'); } catch (err) { if (process.env.OMP_PLAYWRIGHT_MODULE || err.code !== 'MODULE_NOT_FOUND') throw err; }
const options = { skip: !pw && 'Set OMP_PLAYWRIGHT_MODULE to run real Chromium geometry tests' };
const bundle = await build({entryPoints:['src/omp/sessionHistory.ts'],bundle:true,write:false,format:'esm',platform:'node'});
const {projectMessages,projectMessage,projectTool} = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
async function fixture(t, {embedded=false, withoutAttachments=false} = {}) {
  const browser = await pw.chromium.launch({executablePath:process.env.OMP_CHROMIUM,headless:true});
  t.after(()=>browser.close());
  const outer = await browser.newPage({viewport:{width:320,height:640}});
  if (embedded) await outer.setContent('<iframe id="surface" style="width:300px;height:610px" srcdoc=""></iframe>');
  const page = embedded ? await (await outer.locator('#surface').elementHandle()).contentFrame() : outer;
  const errors = [];
  outer.on('pageerror', err=>errors.push(String(err)));
  outer.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
  const provider = await fs.readFile('src/chat/chatViewProvider.ts','utf8');
  const body = provider.match(/<body>([\s\S]*?)<\/body>/)[1].replace(/<script\b[\s\S]*?<\/script>/g,'');
  await page.setContent(body);
  if (withoutAttachments) await page.locator('#attachments').evaluate(el=>el.remove());
  await page.addStyleTag({path:'media/chat.css'});
  await page.addScriptTag({path:'media/omp-form.js'});
  await page.evaluate(()=>{window.posts=[];window.acquireVsCodeApi=()=>({postMessage:m=>posts.push(m)});});
  await page.addScriptTag({path:'media/chat.js'});
  const send = (...events)=>page.evaluate(es=>{for(const data of es)window.dispatchEvent(new MessageEvent('message',{data}));},events.map(e=>({tabId:'A',generation:1,...e})));
  const frame = ()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const ready = (messages,extra={})=>send({type:'ready',activeTabId:'A',status:{state:'ready'},messages,tabs:[{id:'A',title:'A'},{id:'B',title:'B'}],...extra});
  return {page,outer,send,ready,frame,errors};
}
const text=(id,value)=>({id,role:'assistant',parts:[{kind:'text',text:value}],createdAt:Date.now()});

test('after 16 and 256 turns, scoped deltas mutate only live articles and preserve the scrolled reader',options,async t=>{
  const {page,send,ready,frame,errors}=await fixture(t);
  const metrics=[];
  for(const n of [16,256]) {
    if (n === 256) await ready([],{tabId:'B',activeTabId:'B',generation:2});
    const rows=Array.from({length:n},(_,i)=>text('h'+i,'old-history-sentinel '+i+'\n\nline two\n\nline three'));
    const a={...text('a','first'),streaming:true}, b={...text('b','second'),streaming:true};
    await ready(projectMessages([...rows,a,b]),{status:{state:'busy'}});await frame();
    assert.ok(await page.locator('article[data-id^="h"]').count() <= 80);
    assert.ok(await page.locator('#messages').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<3));
    const selected=await page.evaluate(()=>{const m=document.querySelector('#messages');m.scrollTop=0;m.dispatchEvent(new Event('scroll'));const para=m.querySelector('.bubble p');const r=document.createRange();r.selectNodeContents(para);getSelection().removeAllRanges();getSelection().addRange(r);window.mutations=[];window.obs=new MutationObserver(rs=>{for(const rec of rs)mutations.push((rec.target.nodeType===1?rec.target:rec.target.parentNode).closest('article')?.dataset.id);});obs.observe(m,{subtree:true,characterData:true,childList:true,attributes:true});return getSelection().toString();});
    const events=Array.from({length:80},(_,i)=>({type:'partDelta',id:i%2?'a':'b',kind:'text',index:0,delta:'!'}));
    const start=performance.now();await send(...events);await frame();
    const ms = Math.round(performance.now()-start);
    assert.equal(await page.locator('[data-id="a"] .bubble').innerText(),'first'+'!'.repeat(40));
    assert.equal(await page.locator('[data-id="b"] .bubble').innerText(),'second'+'!'.repeat(40));
    const measured=await page.evaluate(()=>{obs.disconnect();return {mutations:mutations.length,historyTouched:mutations.some(x=>x?.startsWith('h')),selection:getSelection().toString(),top:document.querySelector('#messages').scrollTop,nodes:document.querySelectorAll('#messages *').length};});
    assert.equal(measured.historyTouched,false);assert.equal(measured.selection,selected);assert.ok(measured.top<3);
    await send({type:'config',showThinking:false});await frame();assert.equal(await page.evaluate(()=>getSelection().toString()),selected);
    // Same-scope reveal snapshot: unchanged articles must retain the range.
    await ready(projectMessages([...rows,a,b]),{showThinking:false});await frame();assert.equal(await page.evaluate(()=>getSelection().toString()),selected);
    metrics.push({prior:n,wireBytes:Buffer.byteLength(JSON.stringify(events.map(e=>({...e,tabId:'A',generation:1})))),ms,nodes:measured.nodes,mutations:measured.mutations});
  }
  assert.equal(metrics[0].wireBytes,metrics[1].wireBytes);assert.ok(metrics.every(m=>m.mutations<=8));t.diagnostic(JSON.stringify(metrics));assert.deepEqual(errors,[]);
});

test('tool acquires output then fails before message end; thought never leaks and collapsed results stay lazy',options,async t=>{
  const {page,send,ready,frame,errors}=await fixture(t,{withoutAttachments:true});
  const tool={id:'call',kind:'tool',name:'read',status:'running'};
  const reply={id:'r',role:'assistant',createdAt:Date.now(),streaming:true,parts:[tool]};
  await ready([reply],{showThinking:false,status:{state:'busy'}});await frame();
  const card=page.locator('details.tool');await card.evaluate(n=>window.originalCard=n);
  const result={...tool,outputPreview:'x'.repeat(2*1024*1024)};
  const projected=projectTool(result);
  const event={type:'toolUpdate',id:'r',index:0,tool:projected};
  assert.ok(Buffer.byteLength(JSON.stringify(event))<2400);
  await send(event);await frame();
  t.diagnostic(`2 MiB raw result: ${Buffer.byteLength(JSON.stringify(event))} bytes in tool update; ${await card.locator('*').count()} collapsed child elements`);
  assert.equal(await card.locator('pre').count(),0);
  await card.locator('summary').click();await frame();assert.equal((await card.locator('pre').innerText()).length,2000);
  await send({type:'toolUpdate',id:'r',index:0,tool:{...tool,status:'error',outputPreview:'failed'}},{type:'partDelta',id:'r',index:1,kind:'thinking',delta:'thought-private-123'});await frame();
  assert.ok(await card.evaluate(n=>n===originalCard&&n.open));assert.equal(await card.locator('.badge.error').count(),1);assert.equal(await card.locator('pre').innerText(),'failed');
  assert.ok(!(await page.locator('body').innerText()).includes('thought-private-123'));
  await card.getByRole('button',{name:/open/i}).click();assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{type:'openToolResult',id:'r',toolId:'call',tabId:'A',generation:1});
  await send({type:'messageEnd',message:text('r','final replacement')},{type:'partDelta',id:'r',index:0,kind:'text',delta:'stale',generation:0});await frame();assert.equal(await page.locator('.bubble').innerText(),'final replacement');
  await ready([{...reply,streaming:false,parts:[{kind:'thinking',text:'hidden'}]},text('s','visible')],{showThinking:false,showTools:false});await frame();assert.equal(await page.locator('article').count(),1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));assert.deepEqual(errors,[]);
});

test('inactive scoped prefill, advertised command selection, native queue and stale prediction',options,async t=>{
  const {page,send,ready,frame,errors}=await fixture(t);
  await ready([],{wordPrediction:true,approvalMode:'always-ask-cached',commands:[{name:'fixture',source:'extension',description:'Fixture action'}]});await frame();
  const draft=page.locator('#input');await draft.fill('A text');await draft.press('End');
  await page.waitForFunction(()=>posts.some(m=>m.type==='predictWord'));
  const req=await page.evaluate(()=>posts.filter(m=>m.type==='predictWord').at(-1));
  await draft.fill('changed');await send({...req,type:'prediction',suggestion:' stale-suffix'});assert.ok(!(await page.locator('body').innerText()).includes('stale-suffix'));
  await send({type:'composerPrefill',text:'inactive text',tabId:'B',generation:2,append:true});assert.equal(await draft.innerText(),'changed');
  await ready([],{tabId:'B',activeTabId:'B',generation:2});await frame();assert.equal(await draft.innerText(),'inactive text');
  await ready([],{commands:[{name:'fixture',source:'extension',description:'Fixture action'}]});await frame();assert.equal(await draft.innerText(),'changed');
  await draft.fill('/fix');await draft.press('End');await draft.press('Enter');assert.deepEqual(await page.evaluate(()=>posts.filter(m=>m.type==='runSlashCommand').at(-1)),{type:'runSlashCommand',command:'fixture',source:'extension',tabId:'A',generation:1});
  await send({type:'queue',queue:{steering:['adopted'],liveSteered:1,followUp:['pending']}});await frame();await page.locator('#queueToggle').click();assert.ok((await page.locator('#queueList').innerText()).includes('adopted'));
  assert.deepEqual(errors,[]);
});

test('Markdown fences, thought privacy, natural thought geometry, running and idle states in a narrow sidebar',options,async t=>{
  const {page,ready,send,frame,errors}=await fixture(t);
  await ready([],{status:{state:'starting'}});await frame();
  assert.ok(await page.locator('#activeStatusBar').isHidden());
  assert.ok(await page.locator('#empty').isVisible());
  assert.equal(await page.locator('#input').getAttribute('aria-disabled'),'true');
  assert.ok(await page.locator('#historyBtn').isEnabled());
  const article={id:'answer',role:'assistant',createdAt:Date.now()-14000,streaming:true,parts:[
    {kind:'thinking',text:'checking\n'.repeat(48)+'- Last private thought',startedAt:Date.now()-14000,streaming:true},
    {kind:'text',text:'Use ``` fences:\n```\nThinking (12s)\n```\nor\n```\nWorking (28s)\n```\n<think>\n```ts\nprivate-code-123\n```\n</think>\nAnswer <img src=x onerror=alert(1)>'}
  ]};
  await ready([article],{status:{state:'busy'}});await frame();
  const details=page.locator('details.thinking.live');
  assert.match(await details.locator('.collapse-title').innerText(),/Thinking for 1[45]s/);
  assert.match(await details.locator('summary').innerText(),/Last private thought/);
  const height=await details.locator('pre').evaluate(p=>({client:p.clientHeight,scroll:p.scrollHeight}));
  assert.ok(height.client>360);assert.ok(height.scroll<=height.client+1);
  assert.deepEqual(await page.locator('.md-pre').allTextContents(),['Thinking (12s)','Working (28s)']);
  assert.equal(await page.locator('article img').count(),0);
  await page.locator('details.thinking:not(.live) summary').click();
  assert.match(await page.locator('details.thinking:not(.live) pre').innerText(),/```ts\nprivate-code-123/);
  assert.ok(await page.locator('#activeStatusBar').isVisible());
  const selection=await page.evaluate(()=>{const p=[...document.querySelectorAll('.bubble p')].find(p=>p.textContent.startsWith('Answer '));const r=document.createRange();r.selectNodeContents(p);getSelection().removeAllRanges();getSelection().addRange(r);return getSelection().toString();});
  await send({type:'config',showThinking:false});await frame();
  assert.equal(await page.locator('details.thinking').count(),0);
  assert.equal(await page.evaluate(()=>getSelection().toString()),selection);
  assert.ok(!(await page.locator('body').innerText()).includes('private-code-123'));
  await send({type:'messageEnd',message:{id:'command',role:'system',parts:[{kind:'text',text:'Local command completed.'}]}});
  await frame();assert.ok(await page.locator('#activeStatusBar').isVisible());
  assert.equal(await page.locator('.msg.system .bubble').innerText(),'Local command completed.');
  await send({type:'messageEnd',message:text('answer','Finished')},{type:'status',status:{state:'ready'}});await frame();
  assert.ok(await page.locator('#activeStatusBar').isHidden());assert.deepEqual(errors,[]);
});

test('pending form stays mounted on reveal; stale submit cannot answer the new generation',options,async t=>{
  const {page,ready,send,frame,errors}=await fixture(t);
  const question={id:'same-id',method:'input',title:'Name',placeholder:'Your name'};
  await ready([],{uiQuestion:question});await frame();
  const input=page.locator('#uiQuestion .ui-q-input');
  await input.fill('Draft answer');await ready([],{uiQuestion:question});await frame();
  assert.equal(await input.inputValue(),'Draft answer');
  await page.evaluate(q=>{
    const old=document.querySelector('#uiQuestion form');
    dispatchEvent(new MessageEvent('message',{data:{type:'ready',activeTabId:'B',tabId:'B',generation:2,status:{state:'ready'},messages:[],uiQuestion:q}}));
    old.requestSubmit();
  },question);
  await frame();assert.equal(await page.evaluate(()=>posts.filter(m=>m.type==='answerUiQuestion').length),0);
  await input.fill('B only');await page.locator('#uiQuestion').getByRole('button',{name:'Submit'}).click();
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{type:'answerUiQuestion',id:'same-id',value:'B only',tabId:'B',generation:2});
  await send({type:'uiQuestion',question:null,tabId:'B',generation:2});await frame();
  assert.ok(await page.locator('#uiQuestion').isHidden());assert.deepEqual(errors,[]);
});

test('prefer pending duplicate over adopted steering, submit modifiers once, and correlate UTF-16 prediction feedback',options,async t=>{
  const {page,ready,send,frame,errors}=await fixture(t);
  await ready([],{status:{state:'busy'},wordPrediction:true,queue:{steering:['same','same','same'],followUp:['later'],liveSteered:1}});await frame();
  await page.locator('#queueToggle').click();
  const queue=page.locator('#queueList .queue-item');
  assert.equal(await queue.nth(0).getByRole('button').count(),0);
  assert.equal(await queue.nth(2).getByRole('button').count(),0);
  await queue.nth(1).getByRole('button',{name:'Remove'}).click();
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{type:'removeQueued',tabId:'A',generation:1,text:'same',queue:'steering',index:1});
  const draft=page.locator('#input');await draft.fill('Hi 🙂');await draft.press('End');
  const request=async expected=>{
    await page.waitForFunction(s=>posts.some(m=>m.type==='predictWord' && m.text===s),expected);
    return page.evaluate(s=>posts.filter(m=>m.type==='predictWord'&&m.text===s).at(-1),expected);
  };
  const first=await request('Hi 🙂');assert.equal(first.position,5);
  await send({...first,type:'prediction',suggestion:' friend'});await draft.press('Tab');
  assert.equal(await draft.innerText(),'Hi 🙂 friend');
  let feedback=await page.evaluate(()=>posts.filter(m=>m.type==='predictionFeedback').at(-1));
  assert.deepEqual(feedback,{type:'predictionFeedback',tabId:'A',generation:1,text:'Hi 🙂',position:5,suggestion:' friend',accepted:true});
  await draft.fill('Hi there');await draft.press('End');const second=await request('Hi there');
  await send({...second,type:'prediction',suggestion:'!'});await draft.press('Escape');
  feedback=await page.evaluate(()=>posts.filter(m=>m.type==='predictionFeedback').at(-1));assert.equal(feedback.accepted,false);assert.equal(feedback.suggestion,'!');assert.equal(feedback.position,8);
  await page.locator('#sendBtn').click({modifiers:['Shift']});assert.deepEqual(await page.evaluate(()=>posts.filter(m=>m.type==='send')),[{type:'send',text:'Hi there',streamingBehavior:'steer',tabId:'A',generation:1}]);
  assert.equal(await page.locator('article').count(),0);assert.deepEqual(errors,[]);
});

test('one long reply pages by native content index without mounting the other tool windows',options,async t=>{
  const {page,ready,send,frame,errors}=await fixture(t);
  const full={id:'long',role:'assistant',parts:Array.from({length:256},(_,i)=>({kind:'tool',id:`t${i}`,name:'read',status:'done'}))};
  await ready([projectMessage(full)]);await frame();assert.equal(await page.locator('details.tool').count(),48);
  await page.getByRole('button',{name:'Earlier parts'}).click();assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{type:'messagePage',id:'long',endIndex:208,tabId:'A',generation:1});
  await send({type:'messagePage',message:projectMessage(full,208)});await frame();
  assert.equal(await page.locator('details.tool').first().getAttribute('data-tool-id'),'t160');
  await send({type:'toolUpdate',id:'long',index:172,tool:{...full.parts[172],status:'error'}});await frame();assert.equal(await page.locator('[data-tool-id=\"t172\"] .badge.error').count(),1);
  await page.getByRole('button',{name:'Later parts'}).click();await frame();
  assert.equal(await page.locator('details.tool').last().getAttribute('data-tool-id'),'t255');
  assert.equal(await page.locator('details.tool').count(),48);assert.deepEqual(errors,[]);
});

test('hidden retained browser frame resumes from one ready snapshot without destroying an open card or reader selection',options,async t=>{
  const {page,outer,ready,frame,errors}=await fixture(t,{embedded:true});
  const reply={id:'kept',role:'assistant',parts:[{kind:'text',text:'Keep this selection.'},{kind:'tool',id:'x',name:'read',status:'done',outputPreview:'visible on demand'}]};
  await ready([reply]);await frame();
  await page.locator('summary').click();await frame();
  await page.evaluate(()=>{
    const p=document.querySelector('.bubble p');const range=document.createRange();range.selectNodeContents(p);getSelection().removeAllRanges();getSelection().addRange(range);
    window.card=document.querySelector('details.tool');
  });
  await outer.locator('#surface').evaluate(e=>e.style.display='none');
  assert.ok(await outer.locator('#surface').isHidden());
  await outer.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await outer.locator('#surface').evaluate(e=>e.style.display='block');
  await ready([reply,text('new-on-reveal','Arrived while hidden')]);await frame();
  assert.equal(await page.evaluate(()=>getSelection().toString()),'Keep this selection.');
  assert.ok(await page.locator('details.tool').evaluate(el=>el===window.card && el.open));
  assert.equal(await page.locator('[data-id="new-on-reveal"] .bubble').innerText(),'Arrived while hidden');assert.deepEqual(errors,[]);
});

test('removed selected command keeps its origin and exact arguments; unknown approval never claims YOLO',options,async t=>{
  const {page,send,ready,frame,errors}=await fixture(t);
  const cmd={name:'fixture',source:'extension',aliases:['fx'],description:'fixture'};
  await ready([],{commands:[cmd]});await frame();
  assert.equal(await page.locator('#approvalLabel').innerText(),'Approval');
  await page.locator('#approvalBtn').click();await page.locator('[data-approval="always-ask-cached"]').click();
  assert.equal(await page.locator('#approvalLabel').innerText(),'Approval');
  await send({type:'config',approvalMode:'always-ask-cached'});await frame();assert.match(await page.locator('#approvalLabel').innerText(),/cached/i);
  const input=page.locator('#input');await input.fill('/fx');await input.press('End');await input.press('Tab');
  await input.press('End');await input.pressSequentially('two  spaces');
  await send({type:'commands',commands:[]});await input.press('Enter');
  assert.deepEqual(await page.evaluate(()=>posts.filter(m=>m.type==='send'||m.type==='runSlashCommand')),[{type:'runSlashCommand',command:'fixture',source:'extension',args:'two  spaces',tabId:'A',generation:1}]);assert.deepEqual(errors,[]);
});

test('busy selected skill preserves the submit modifier and otherwise defers to the native follow-up default',options,async t=>{
  const {page,ready,frame,errors}=await fixture(t);
  await ready([],{status:{state:'busy'},commands:[{name:'fixture',source:'skill',description:'Chosen skill'}]});await frame();
  const draft=page.locator('#input'), button=page.locator('#sendBtn');
  for (const modifiers of [['Shift'],[]]) {
    await draft.fill('/fix');await draft.press('End');await draft.press('Tab');
    await draft.press('End');await draft.pressSequentially('apply this');
    await button.click({modifiers});
  }
  const common={type:'runSlashCommand',command:'fixture',source:'skill',args:'apply this',tabId:'A',generation:1};
  assert.deepEqual(await page.evaluate(()=>posts.filter(m=>m.type==='send'||m.type==='runSlashCommand')),[{...common,streamingBehavior:'steer'},common]);
  assert.deepEqual(errors,[]);
});

test('explicit future tool result opens a scoped raster preview; stale data cannot reopen it',options,async t=>{
  const {page,send,ready,frame,errors}=await fixture(t);
  const tool={kind:'tool',id:'pixel',name:'future.snapshot',status:'done',outputPreview:'[image/png]'};
  await ready([{id:'reply',role:'assistant',parts:[tool]}],{historyTruncated:true});await frame();
  const img=page.locator('#imagePreviewImg');
  assert.equal(await img.getAttribute('src'),null);
  await page.getByRole('button',{name:'Browse conversation history'}).click();
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{type:'browseTranscript',tabId:'A',generation:1});
  await page.locator('summary').click();await frame();
  await page.locator('details.tool').getByRole('button',{name:/open/i}).click();
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{type:'openToolResult',id:'reply',toolId:'pixel',tabId:'A',generation:1});
  const image={type:'toolImage',src:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKXkAAAAASUVORK5CYII=',alt:'Native screenshot'};
  await send(image);await frame();assert.ok(await img.isVisible());
  assert.deepEqual(await img.evaluate(async el=>{await el.decode();return [el.naturalWidth,el.naturalHeight,el.alt]}),[1,1,'Native screenshot']);
  await send({...image,src:'data:image/bmp;base64,Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',alt:'Bitmap'});await frame();
  assert.deepEqual(await img.evaluate(async el=>{await el.decode();return [el.naturalWidth,el.naturalHeight,el.alt]}),[1,1,'Bitmap']);
  await ready([],{tabId:'B',activeTabId:'B',generation:2});await send(image);await frame();
  assert.ok(await img.isHidden());assert.equal(await img.getAttribute('src'),null);assert.deepEqual(errors,[]);
});

test('native widgets flank the editor; empty or stale scoped widgets do not linger',options,async t=>{
  const {page,ready,send,frame}=await fixture(t);
  await ready([],{extensionStatus:['Before'],extensionStatusBelow:['<button>After</button>']});await frame();
  const input=page.locator('#input');
  const adjacent=()=>input.evaluate(el=>[el.previousElementSibling?.textContent,el.nextElementSibling?.textContent]);
  assert.deepEqual(await adjacent(),['Before','<button>After</button>']);assert.equal(await page.locator('.extension-status button').count(),0);
  await send({type:'extensionStatus',items:['Changed'],below:['New placement']});assert.deepEqual(await adjacent(),['Changed','New placement']);
  await ready([],{activeTabId:'B',tabId:'B',generation:2});await send({type:'extensionStatus',items:[],below:['Old scope']});await frame();
  assert.equal(await page.locator('.extension-status:visible').count(),0);
});

test('exact and alias command matches outrank prefixes, substrings and descriptions for keyboard submission',options,async t=>{
  const {page,ready,frame}=await fixture(t);
  await ready([],{commands:[
    {name:'details',source:'builtin',description:'context report'},{name:'extended-context',source:'builtin'},
    {name:'contextual',source:'builtin'},{name:'context',aliases:['ctx'],source:'builtin'},{name:'not-ctx',source:'extension'},
  ]});await frame();
  const input=page.locator('#input');
  for (const token of ['/context','/ctx']) {await input.fill(token);await input.press('End');await input.press('Enter');}
  assert.deepEqual(await page.evaluate(()=>posts.filter(m=>m.type==='runSlashCommand').map(m=>m.command)),['context','context']);
});

test('active and inactive appended arguments retain the original command even after its removal',options,async t=>{
  const {page,ready,send,frame}=await fixture(t);
  const commands=[{name:'fixture',source:'skill'}], draft=page.locator('#input');
  for (const inactive of [false,true]) {
    await ready([],{commands});await frame();await draft.fill('/fix');await draft.press('End');await draft.press('Tab');
    if (inactive) {await ready([],{tabId:'B',activeTabId:'B'});await frame();}
    await send({type:'composerPrefill',append:true,text:'recalled'});
    if (inactive) {await ready([],{commands:[]});await frame();} else await send({type:'commands',commands:[]});
    await draft.press('Enter');
  }
  const expected={type:'runSlashCommand',command:'fixture',source:'skill',args:'recalled',tabId:'A',generation:1};
  assert.deepEqual(await page.evaluate(()=>posts.filter(m=>m.type==='runSlashCommand'||m.type==='send')),[expected,expected]);
});

test('authoritative end corrects a mounted older page and shrunk messages cannot request a vanished page',options,async t=>{
  const {page,ready,send,frame}=await fixture(t);
  const full={id:'reply',role:'assistant',streaming:true,parts:Array.from({length:150},(_,i)=>({kind:'text',text:`provisional ${i}`}))};
  await ready([projectMessage(full)]);await frame();await page.getByRole('button',{name:'Earlier parts'}).click();
  await send({type:'messagePage',message:projectMessage(full,102)});await frame();
  const final={...full,streaming:false,parts:full.parts.map((p,i)=>({...p,text:`final ${i}`}))};
  await send({type:'messageEnd',message:projectMessage(final)});await frame();
  assert.equal(await page.evaluate(()=>posts.filter(m=>m.type==='messagePage'&&m.endIndex===102).length),2);
  await send({type:'messagePage',message:projectMessage(final,102)});await frame();assert.equal(await page.locator('.bubble').first().innerText(),'final 54');
  await send({type:'messageEnd',message:projectMessage({...final,parts:final.parts.slice(0,2)})},{type:'messagePage',message:projectMessage(full,102)});await frame();
  assert.deepEqual(await page.locator('.bubble').allInnerTexts(),['final 0','final 1']);assert.equal(await page.getByRole('button',{name:'Later parts'}).count(),0);
});

test('a truncated Markdown heading does not stall rendering or the updated usage ring',options,async t=>{
  const {page,ready,send,frame}=await fixture(t);
  const truncated=projectMessage(text('heading','x'.repeat(16_381)+'\n# Heading'));
  assert.ok(truncated.parts[0].text.endsWith('# '));
  await ready([truncated]);await frame();assert.match(await page.locator('.bubble').innerText(),/#/);
  await send({type:'config',contextUsage:{tokens:67,contextWindow:100,percent:67}});await frame();
  assert.equal(await page.locator('#usageLabel').innerText(),'67.0%');
  await send({type:'config',contextUsage:null});await frame();assert.equal(await page.locator('#usageLabel').innerText(),'0%');
});
