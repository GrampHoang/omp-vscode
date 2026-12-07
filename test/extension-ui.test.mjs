import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../', import.meta.url));
const native = {
  workspace: { isTrusted:true }, window:{},
  CancellationTokenSource:class {
    token={isCancellationRequested:false};
    cancel(){this.token.isCancellationRequested=true;}
    dispose(){}
  }
};
const { outputFiles } = await build({ entryPoints: [path.join(root, 'src/omp/extensionUi.ts')], bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node18', external: ['vscode'] });
const mod = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, id => id === 'vscode' ? native : createRequire(import.meta.url)(id));
const { ExtensionUi } = mod.exports;

function harness() {
  const replies = [], presentations = [], sessions = new Map();
  for (const tab of ['a', 'b']) sessions.set(tab, { generation: 1, sendUiResponse(id, answer) { replies.push([tab, id, answer]); } });
  const ui = new ExtensionUi(tab => sessions.get(tab), event => presentations.push(event));
  const wire = (tab, method, extra, id = 'ui_1', gen = 1) => ui.onWireEvent(tab, gen, { type: 'extension_ui_request', method, id, ...extra });
  return { ui, wire, replies, presentations, sessions };
}
const html = `<img src="https://invalid.test/outside"><form action="https://invalid.test/submit" data-action="insert" onsubmit="bad()"><fieldset><legend>Delivery</legend>
<label for="num">Priority</label><input id="num" type="number" name="priority" min="1" max="4" required value="2">
<input type="hidden" name="version" value="1"><label><input type="checkbox" name="platforms" value="linux" checked>Linux</label>
<label><input type="checkbox" name="platforms" value="other-os" disabled checked>Disabled OS</label>
<select name="sizes" multiple><option selected>S</option><option>M</option></select>
<img src="https://invalid.test/img" alt="diagram"><svg><title>Workflow</title><use href="https://invalid.test/svg"/></svg>
<script>bad()</script><iframe src="https://invalid.test/frame"></iframe><input name="__proto__" type="hidden" value="safe"></fieldset></form>`;
const validData = () => ({ priority: 2, version: '1', platforms: ['linux', 'BSD'], sizes: ['S', 'M'], ['__proto__']: 'safe' });

test('same request ID on two connections, FIFO and generation replacement never cross-answer', () => {
  const { ui, wire, replies, sessions } = harness();
  wire('a','confirm',{title:'Allow?', message:'A'}); wire('b','input',{title:'B',secret:true}); wire('a','editor',{title:'Next',prefill:'draft'},'next');
  assert.equal(ui.answer('a',1,'next',{value:'premature'}), false);
  assert.equal(ui.answer('a',1,'ui_1',{value:'wrong method'}), false);
  assert.equal(ui.answer('a',1,'ui_1',{confirmed:true, cancelled:true}), false);
  assert.equal(ui.answer('b',1,'ui_1',{cancelled:true}), true);
  assert.equal(ui.answer('a',1,'ui_1',{confirmed:false}), true);
  assert.deepEqual(replies, [['b','ui_1',{cancelled:true}], ['a','ui_1',{confirmed:false}]]);
  assert.equal(ui.current('a',1).prefill,'draft'); sessions.get('a').generation++;
  assert.equal(ui.answer('a',1,'next',{value:'stale'}), false);
  wire('a','confirm',{title:'New',message:'New'},'ui_1',2); wire('a','cancel',{targetId:'ui_1'},'cancel',1);
  assert.equal(ui.current('a',2).title,'New'); wire('a','cancel',{targetId:'ui_1'},'cancel',2);
  assert.equal(ui.current('a',2),null);
});

test('selected labels, multiplicity and ask order are checked against the original request', () => {
  const {ui,wire} = harness(); wire('a','select',{title:'Choose',options:['a','b']});
  assert.equal(ui.answer('a',1,'ui_1',{value:'forged'}),false); assert.equal(ui.answer('a',1,'ui_1',{value:'b'}),true);
  wire('a','ask',{questions:[{id:'1',question:'First?',options:[{label:'x'}]}, {id:'2',multi:true,question:'Second?',options:[{label:'y'}]}]},'ask');
  const one = {id:'1',selectedOptions:['x']}, two = {id:'2',selectedOptions:['y'],customInput:'details'};
  for (const answers of [[two,one],[{...one,customInput:'x'},two],[one,{...two,selectedOptions:['y','y']}],[{...one,selectedOptions:['injected']},two]]) assert.equal(ui.answer('a',1,'ask',{answers}),false);
  assert.equal(ui.answer('a',1,'ask',{answers:[one,two]}),true);
});

test('form has no executable markup, fetchable content or clobbering; host rejects forged values', () => {
  const {ui,wire,replies} = harness(); wire('a','form',{html});
  const shown = JSON.stringify(ui.current('a',1)); assert.doesNotMatch(shown,/invalid\.test|data-action|bad\(\)|onsubmit/); assert.match(shown,/Workflow/); assert.match(shown,/diagram/);
  for (const change of [{priority:5},{priority:'2'},{version:'tampered'},{platforms:['other-os']},{platforms:['BSD','Solaris']},{sizes:['bogus']},{exec:'unknown'},{priority:''}]) assert.equal(ui.answer('a',1,'ui_1',{data:{...validData(),...change}}),false);
  assert.equal(ui.answer('a',1,'ui_1',{data:validData()}),true); assert.deepEqual(JSON.parse(JSON.stringify(replies[0][2].data)),validData());
  assert.equal(ui.answer('a',1,'ui_1',{data:validData()}),false);
});

test('raw table forms label vertical choices by row, matrix choices by column, without changing submitted values', () => {
  const {ui,wire,replies}=harness();
  wire('a','form',{html:`<table>
    <tr><th>Region</th><th>Latency</th><th>Deploy to</th></tr>
    <tr><td><img src="https://invalid.test/region" alt="Paris"></td><td>22 ms</td><td><input type="checkbox" name="hosts" value="p"></td></tr>
    <tr><td>Seoul<input type="hidden" name="zone" value="ap"></td><td>14 ms</td><td><label>Backup<input type="checkbox" name="hosts" value="s"></label></td></tr>
    </table><table><tr><th>Service</th><th>Accept</th><th>Reject</th></tr>
    <tr><td>Mail</td><td><input type="radio" name="mail" value="y"></td><td><input type="radio" name="mail" value="n"></td></tr></table>`});
  const groups=ui.current('a',1).form.blocks.filter(b=>b.kind==='choice');
  assert.deepEqual(groups.map(g=>[g.label,...g.options.map(o=>o.label)]), [
    ['Deploy to','Paris · 22 ms','Backup · Seoul · 14 ms'], ['Mail','Accept','Reject']
  ]);
  assert.doesNotMatch(JSON.stringify(groups),/invalid\.test/);
  assert.equal(ui.answer('a',1,'ui_1',{data:{hosts:['s'],mail:'y',zone:'ap'}}),true);
  assert.deepEqual(replies[0][2].data,{hosts:['s'],mail:'y',zone:'ap'});
});

test('cards distinguish decline from skip; controls embedded in cards cannot submit', () => {
  const {ui,wire,replies} = harness(); wire('a','form',{html:'<booldeck yes="Ship" no="Hold"><card name="first">Package<input name="ignore"></card><card name="second">Deploy?</card></booldeck>'});
  assert.equal(ui.answer('a',1,'ui_1',{data:{first:'no'}}),false); assert.equal(ui.answer('a',1,'ui_1',{data:{ignore:'yes'}}),false);
  assert.equal(ui.answer('a',1,'ui_1',{data:{first:false}}),true); assert.deepEqual({...replies[0][2].data},{first:false});
});

test('presentation whitelist, scheme and queue deadline do not invoke arbitrary actions or synthesize consent', async () => {
  const {ui,wire,presentations,replies}=harness(); wire('a','set_editor_text',{text:'draft'}); wire('b','setStatus',{statusKey:'hint',statusText:'busy'});
  wire('a','setWidget',{widgetKey:'progress',widgetLines:['step'],widgetPlacement:'belowEditor'}); wire('b','setTitle',{title:'Native title'});
  wire('a','open_url',{url:'command:workbench.action.closeWindow'}); wire('a','unknown',{text:'inject'},'future'); wire('a','notify',{notifyType:'warning',message:'notice'});
  assert.deepEqual(presentations.map(e=>[e.tabId,e.type]),[['a','set_editor_text'],['b','setStatus'],['a','setWidget'],['b','setTitle'],['a','notify']]);
  wire('a','confirm',{title:'?',message:'?',timeout:5}); await new Promise(resolve=>setTimeout(resolve,20)); assert.equal(ui.current('a',1),null); assert.deepEqual(replies,[['a','future',{cancelled:true}]]);
});

test('logout selects the native provider/account and stops on stale tab at the confirmation boundary', async () => {
  for(const stale of [true,false]) {
    const {ui,sessions}=harness(); const calls=[]; let active=true;
    sessions.get('a').call=async cmd=>{ calls.push(cmd); return cmd.type==='get_login_providers'?{providers:[{id:'p',name:'Provider',available:true,authenticated:true}]}:cmd.type==='get_logout_accounts'?{accounts:[{credentialId:42,provider:'p',type:'oauth',label:'Person',detail:'Account',active:true}]}:{}; };
    native.window.showQuickPick=async items=>items[0]; native.window.showWarningMessage=async(_title,_opts,button)=>{ if(stale) active=false; return button; }; native.window.showInformationMessage=async()=>{};
    await ui.auth('a',1,'logout',()=>active); assert.deepEqual(calls.map(c=>c.type),stale?['get_login_providers','get_logout_accounts']:['get_login_providers','get_logout_accounts','logout']);
    if(!stale) assert.deepEqual(calls.at(-1),{type:'logout',providerId:'p',credentialId:42});
  }
});

test('OAuth challenges stay native: reject secret/pre-URL input, honour cancel and never expose a code to another tab', async () => {
  const {ui,wire,sessions,replies,presentations}=harness();
  const prompts=[], resolvers=[], tokens=[];
  native.window.showInputBox=(options,token)=>new Promise(resolve=>{prompts.push(options);tokens.push(token);resolvers.push(resolve);});
  native.window.showQuickPick=async items=>items[0];
  native.window.showInformationMessage=async()=>{};
  let started, finishLogin, active=true;
  const invoked=new Promise(resolve=>{started=resolve;});
  sessions.get('a').call=async cmd=>{
    if (cmd.type==='get_login_providers') return {providers:[{id:'fixture',name:'Fixture',available:true,authenticated:false}]};
    assert.deepEqual(cmd,{type:'login',providerId:'fixture'});
    return new Promise(resolve=>{finishLogin=resolve;started();});
  };
  const login=ui.auth('a',1,'login',()=>active); await invoked;
  wire('a','input',{title:'Pre-URL challenge'},'pre');
  wire('a','open_url',{url:'https://example.invalid/oauth',launchUrl:'https://malicious.invalid'});
  assert.equal(presentations.find(e=>e.type==='open_url').launchUrl,undefined);
  wire('a','input',{title:'Provider secret',secret:true},'key'); assert.deepEqual(prompts,[]);
  wire('a','input',{title:'Paste authorization code'},'code');
  assert.equal(ui.current('a',1),null); assert.equal(ui.answer('a',1,'code',{value:'webview'}),false);
  wire('b','input',{title:'Same ID in another tab'},'code'); assert.equal(ui.current('b',1).id,'code');
  wire('a','cancel',{targetId:'code'},'deadline'); assert.equal(tokens[0].isCancellationRequested,true);
  resolvers.shift()('late'); await Promise.resolve(); assert.equal(replies.some(r=>r[1]==='code'),false);
  wire('a','input',{title:'Paste authorization code'},'next');
  active=false;resolvers.shift()('stale');await Promise.resolve();finishLogin({});await login;
  assert.deepEqual(replies,[['a','pre',{cancelled:true}],['a','key',{cancelled:true}],['a','next',{cancelled:true}]]);
  assert.equal(presentations.some(e=>JSON.stringify(e).includes('stale')),false);
});

test('losing workspace trust cannot answer an already displayed confirmation', () => {
  const {ui,wire,replies}=harness();wire('a','confirm',{title:'Approve?',message:'Apply'});
  native.workspace.isTrusted=false;
  try {assert.equal(ui.answer('a',1,'ui_1',{confirmed:true}),false);assert.deepEqual(replies,[]);}
  finally {native.workspace.isTrusted=true;}
});

test('isolated Chromium submits native forms by keyboard without fetching or executing source markup', { skip: !process.env.OMP_PLAYWRIGHT_MODULE, timeout: 15000 }, async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.OMP_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({executablePath:process.env.OMP_CHROMIUM});
  try {
    const page = await browser.newPage(); const requests=[]; await page.route('**/*',route=>{requests.push(route.request().url());return route.abort();});
    await page.setContent('<main id="mount"></main>');
    await page.addScriptTag({path:path.join(root,'media/omp-form.js')});
    const {ui,wire}=harness();
    const render=async(method,extra)=>{
      ui.clear('a');wire('a',method,extra);await page.evaluate(q=>{
        globalThis.answers=[];globalThis.ompForm.render(document.querySelector('main'),q,a=>globalThis.answers.push(a));
      },ui.current('a',1));
    };
    await render('form',{html});
    const section=page.getByRole('group',{name:'Delivery',exact:true});
    assert.equal(await section.getByLabel('Priority').count(),1);
    await page.getByLabel('Priority').fill('9');
    await page.getByRole('button',{name:'Submit',exact:true}).click();
    assert.deepEqual(await page.evaluate(()=>answers),[]);
    await page.getByLabel('Priority').fill('2'); await page.getByRole('checkbox',{name:'Other',exact:true}).check();
    await page.getByRole('textbox',{name:'Other text'}).fill('BSD'); await page.getByRole('listbox').selectOption(['S','M']);
    assert.equal(await page.getByRole('checkbox',{name:'Disabled OS'}).isDisabled(),true);
    await page.getByLabel('Priority').press('Enter'); await page.getByLabel('Priority').press('Enter');
    // Playwright's object serializer skips __proto__; use the JSON wire representation.
    const submitted=JSON.parse(await page.evaluate(()=>JSON.stringify(answers)));assert.deepEqual(submitted,[{data:validData()}]); assert.equal(ui.answer('a',1,'ui_1',submitted[0]),true);
    assert.equal(await page.locator('[data-action],img,iframe,svg,form[action],a[href]').count(),0);
    assert.deepEqual(requests,[]);
    await render('form',{html:'<booldeck no="Hold"><card name="release">Release?</card><card name="later">Later?</card></booldeck>'});
    await page.getByRole('group',{name:'Release?'}).getByLabel('Hold').check();await page.getByRole('button',{name:'Submit',exact:true}).press('Enter');
    assert.deepEqual(await page.evaluate(()=>answers),[{data:{release:false}}]);
    await render('ask',{questions:[{id:'color',question:'Color?',options:[{label:'Red',preview:'Warm'}]},{id:'size',question:'Size?',options:[]}]});
    await page.getByRole('radio',{name:/Red/}).check();await page.getByRole('group',{name:'Size?'}).getByRole('textbox').fill('custom size');
    await page.getByRole('button',{name:'Submit',exact:true}).click();
    assert.deepEqual(await page.evaluate(()=>answers),[{answers:[{id:'color',selectedOptions:['Red']},{id:'size',selectedOptions:[],customInput:'custom size'}]}]);
    await render('select',{title:'Review',options:['Apple','Done'],optionDetails:[{description:'First fruit'}],selectionMarker:'checkbox',checkedIndices:[0],markableCount:1,initialIndex:1});
    assert.match(await page.getByRole('button',{name:/Apple/}).innerText(),/First fruit/);assert.equal(await page.evaluate(()=>document.activeElement.textContent.includes('Done')),true);
    await page.keyboard.press('Enter');assert.deepEqual(await page.evaluate(()=>answers),[{value:'Done'}]);
    await render('select',{title:'Pick',options:['Red','Blue'],selectionMarker:'radio',initialIndex:0});
    await page.keyboard.press('ArrowDown');
    assert.match(await page.getByRole('button',{name:/Blue/}).textContent(),/\(\*\)/);
    await page.keyboard.press('Enter'); assert.deepEqual(await page.evaluate(()=>answers),[{value:'Blue'}]);
    await render('editor',{title:'Draft',prefill:'Existing draft'}); await page.getByRole('textbox').press('End');await page.getByRole('textbox').press('Enter');
    assert.deepEqual(await page.evaluate(()=>answers),[]);await page.getByRole('textbox').press('Escape');assert.deepEqual(await page.evaluate(()=>answers),[{cancelled:true}]);
    await render('input',{title:'Masked value',secret:true}); await page.locator('input[type=password]').fill('local dummy');await page.locator('input').press('Enter');assert.deepEqual(await page.evaluate(()=>answers),[{value:'local dummy'}]);
    await render('confirm',{title:'Allow?',message:'Proceed?'});await page.getByRole('button',{name:'No',exact:true}).press('Enter');assert.deepEqual(await page.evaluate(()=>answers),[{confirmed:false}]);
  } finally {await browser.close();}
});

test('isolated OMP 19.x extension receives a host-validated startup form response without a model turn', {skip:!process.env.OMP_FIXTURE_BINARY,timeout:15000}, async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'omp-extension-form-'));
  const fixture=path.join(dir,'form.js');
  await writeFile(fixture,`export default pi => {
    globalThis.fetch = async () => { throw new Error('offline form fixture'); };
    pi.on('session_start', async (_event,ctx)=>{
      const value=await ctx.ui.formDialog(${JSON.stringify(html)});
      ctx.ui.notify('form-result:'+JSON.stringify(value?.data));
    });
  };`);
  const child=spawn(process.env.OMP_FIXTURE_BINARY,['--mode','rpc-ui','--trusted-extension',fixture,'--provider','anthropic','--model','claude-sonnet-4-5','--no-session','--no-skills','--no-rules'],{
    cwd:dir,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:path.join(dir,'agent'),XDG_CONFIG_HOME:path.join(dir,'config'),XDG_DATA_HOME:path.join(dir,'data'),XDG_CACHE_HOME:path.join(dir,'cache'),PI_TEST_RUNTIME:'1',CI:'true'},stdio:['pipe','pipe','pipe']
  });
  const timeout=setTimeout(()=>child.kill('SIGKILL'),12000);
  const exited=new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});
  let diagnostics=''; child.stderr.on('data',chunk=>{diagnostics=(diagnostics+chunk.toString()).slice(-3000);});
  const origin={generation:1,sendUiResponse(id,answer){child.stdin.write(JSON.stringify({type:'extension_ui_response',id,...answer})+'\n');}};
  const ui=new ExtensionUi(()=>origin,()=>{});
  try{
    let result;
    for await(const line of createInterface({input:child.stdout})){
      const e=JSON.parse(line);ui.onWireEvent('a',1,e);
      if(e.method==='form')assert.equal(ui.answer('a',1,e.id,{data:validData()}),true);
      if(e.method==='notify' && e.message.startsWith('form-result:')){result=JSON.parse(e.message.slice(12));break;}
    }
    assert.deepEqual(result,validData(), diagnostics || 'Engine did not return the submitted form data.');
  }finally{clearTimeout(timeout);child.stdin.end();child.kill();await exited;await rm(dir,{recursive:true,force:true});}
});
