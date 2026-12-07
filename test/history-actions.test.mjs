import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const require = createRequire(import.meta.url);
const one = '01900001-1122-7000-aaaa-123456789abc';
const two = '01900002-1122-7000-aaaa-123456789abc';
const secret = 'NEVER_ECHO_PRIVATE_FRAGMENT';
const link = `https://share.example/snapshot#${secret}`;
async function load(path, vscode = {}, cli) {
  const {outputFiles} = await build({entryPoints:[path], bundle:true, write:false, format:'cjs', platform:'node', external:['vscode','./cliOperations','../omp/cliOperations']});
  const module = {exports:{}};
  Function('require','module','exports',outputFiles[0].text)(id => id === 'vscode' ? vscode : id.endsWith('cliOperations') ? {
    runOmpCli:cli, decodeSessionLease:x=>x, renderOmpToFile:(exe,id,cwd,dest,scope)=>cli(exe,['stream-render',id,dest],cwd,undefined,scope),
  } : require(id),module,module.exports);
  return module.exports;
}

test('native completion rows distinguish equal labels; preserve text after first tab and reject path/prefix', async () => {
  const {listOmpSessions} = await load('src/omp/sessionCatalog.ts', {}, async () => ({stdout:`${two}\tsame\n${one}\tsame\n${one}\tx\n${two.slice(0,8)}\tbad\n/tmp/file\tbad\n`}));
  assert.deepEqual(await listOmpSessions('omp','/test'), [{id:two,title:'same'},{id:one,title:'same'}]);
  const another = await load('src/omp/sessionCatalog.ts', {}, async () => ({stdout:`${one}\tfirst\tsecond\n`}));
  assert.equal((await another.listOmpSessions('omp','/test'))[0].title,'first\tsecond');
});

async function harness({pick = () => undefined, warn = () => undefined, info = () => undefined, input, progress, rpc = () => ({}), cli = () => {throw Error('unexpected CLI')}, share = () => '', status='ready', id=one, destination}={}) {
  const notices=[], copies=[], opened=[], drafts=[], calls=[], picks=[], commands=[];
  let locked=false;
  const session={generation:3, getSessionId:()=>id, getWorkspaceCwdPath:()=>'/origin', getStatus:()=>({state:status}), ensureStarted:async()=>{}, reloadMessages:async()=>{session.generation++}, refreshSessionState:async()=>{}, runPrivateShare:share,
    getHistoryCliLaunch:()=>({executable:'frozen-omp',cwd:'/origin',scope:{profile:'old',overlays:[]}}),
    runHistoryEffect:async work=>{if(locked)throw Error('session changing');locked=true;try{return await work()}finally{locked=false}},
    call:async cmd=>{calls.push(cmd);return rpc(cmd)}};
  const tabs={getSession:key=>key==='target'?session:undefined, getActiveId:()=>'another',getTabTitle:()=>'captured',getWorkspaceCwdPath:()=>'/origin', findTabIdBySessionId:()=>undefined, getSessionIdForTab:()=>id, renameTab:()=>true};
  const vs = {
    ProgressLocation:{Notification:15}, Uri:{parse:x=>x,file:x=>({fsPath:x,scheme:'file'})},
    workspace:{isTrusted:true,getConfiguration:()=>({get:(_k,defaultValue)=>defaultValue})},
    env:{clipboard:{writeText:x=>copies.push(x)},openExternal:x=>opened.push(x)},
    window:{
      withProgress:progress, showInputBox:input,
      showSaveDialog:()=>destination && {scheme:'file',fsPath:destination},
      showQuickPick:(items,opts)=>{picks.push(items);return pick(items,opts,session)},
      showWarningMessage:(...xs)=>{notices.push(xs[0]);return warn(...xs)},
      showErrorMessage:x=>notices.push(x),
      showInformationMessage:(...xs)=>{notices.push(xs[0]);return info(...xs)},
      setStatusBarMessage:x=>notices.push(x),
    },
  };
  const {captureHistory,isShareCommand}=await load('src/chat/historyActions.ts',vs,async (exe,args,cwd,_signal,scope)=>{commands.push({args,cwd});assert.equal(exe,'frozen-omp');assert.equal(scope.profile,'old');return cli(args,cwd)});
  return {scope:captureHistory(tabs,'target',s=>drafts.push(s)), isShareCommand,session,notices,copies,opened,calls,picks,drafts,commands};
}

test('private live share confirms once, never echoes output, and copies full keyed URL only on request',async()=>{
  let uploads=0;
  const h=await harness({warn:(_m,_o,yes)=>yes,info:(_m,...buttons)=>buttons.find(x=>x.startsWith('Copy')),share:()=>{uploads++;return `Share URL: ${link}\nGist: https://gist.github.com/opaque\nNote: large content was trimmed to fit the share size limit.`}});
  for(const input of ['/share',' /share\toptions ','/share:anything','/share\nanything'])assert.equal(h.isShareCommand(input),true);
  assert.equal(h.isShareCommand('/shared'),false);
  await h.scope.run('share');
  assert.equal(uploads,1); assert.deepEqual(h.copies,[link]); assert.deepEqual(h.opened,[]); assert.doesNotMatch(h.notices.join('\n'),new RegExp(secret+'|gist.github.com')); assert.match(h.notices.join('\n'),/trim/i);
});

test('failed or dismissed private share never copies, opens, retries or exposes diagnostic', async()=>{
  let uploads=0;
  const h=await harness({warn:(_m,_o,yes)=>yes,share:()=>{uploads++;return `Failed to share session: ${link}`}});
  await h.scope.run('share');assert.equal(uploads,1);assert.deepEqual(h.commands,[]);assert.deepEqual(h.copies,[]);assert.deepEqual(h.opened,[]);assert.doesNotMatch(h.notices.join('\n'),new RegExp(secret));
  const cancel=await harness({share:()=>{throw Error('must not upload')}});await cancel.scope.run('share');assert.deepEqual(cancel.copies,[]);
  for (const report of [`Share URL: ${link}`, `Share URL: command:unsafe#${secret}`]) {
    const dismiss=await harness({warn:(_m,_o,yes)=>yes,share:()=>report});
    await dismiss.scope.run('share');assert.deepEqual(dismiss.copies,[]);assert.deepEqual(dismiss.opened,[]);assert.doesNotMatch(dismiss.notices.join(),new RegExp(secret));
  }
});

test('inactive-tab copy uses full native render of original exact ID; missing ID never renders most recent',async()=>{
  const h=await harness({cli:()=>({stdout:'complete, including earlier turns\n'})});await h.scope.run('copy');
  assert.deepEqual(h.commands,[{args:['render',one,'--plain'],cwd:'/origin'}]);assert.deepEqual(h.copies,['complete, including earlier turns\n']);
  const missing=await harness({id:''});await missing.scope.run('copy');assert.deepEqual(missing.commands,[]);assert.deepEqual(missing.copies,[]);
});

test('busy or cancelled exact switch never creates fresh session or retries; stale picker cannot write into restarted tab',async()=>{
  const busy=await harness({status:'busy',warn:(_m,_o,yes)=>yes});await busy.scope.run('saved',two);assert.deepEqual(busy.calls,[]);
  const cancelled=await harness({warn:(_m,_o,yes)=>yes,rpc:cmd=>cmd.type === 'get_session_lease' ? {held:[],unknown:[]} : {cancelled:true}});await cancelled.scope.run('saved',two);assert.deepEqual(cancelled.calls,[{type:'get_session_lease',sessionIds:[two]},{type:'switch_session',sessionId:two}]);assert.deepEqual(cancelled.drafts,[]);
  const stale=await harness({pick:(items,_opts,s)=>{s.generation++;return items.find(r=>r.label.includes('Clear'))},warn:(_m,_o,yes)=>yes});await stale.scope.run('menu');assert.deepEqual(stale.calls,[]);
});

test('unknown saved-session lease never opens the original; declining fork causes no effects',async()=>{
  let confirmedFork=false;
  const h=await harness({rpc:()=>({unknown:[two],held:[]}),warn:(_text,_opts,button)=>{if(/fork/i.test(button)){confirmedFork=true;return undefined}return button}});
  await h.scope.run('saved',two);
  assert.equal(confirmedFork,true);assert.deepEqual(h.calls,[{type:'get_session_lease',sessionIds:[two]}]);
});

test('clear and new-in-tab require separate confirmations; declined changes are never admitted',async()=>{
  let button;
  const h=await harness({warn:(_message,_options,yes)=>{button=yes;return undefined}});
  await h.scope.run('clear');
  assert.match(button,/clear/i);
  await h.scope.run('newSession');
  assert.match(button,/fresh|new/i);
  assert.deepEqual(h.calls,[]);
});

test('typed fork forks the whole original session, never opens a pane; typed branch requires a durable user entry',async()=>{
  const h=await harness({warn:(_m,_o,yes)=>yes,rpc:cmd=>{
    if(cmd.type==='get_entries') return {entries:[{id:'u',type:'message',message:{role:'user',content:'restore me'}}],leafId:'leaf'};
    if(cmd.type==='branch') return {cancelled:false,text:'restore me'};
    return {cancelled:false};
  }});
  await h.scope.run('fork'); await h.scope.run('fork','pane'); await h.scope.run('branch','u');
  assert.deepEqual(h.calls.filter(c=>['branch','fork'].includes(c.type)),[{type:'fork'},{type:'branch',entryId:'u'}]);
  assert.deepEqual(h.drafts,['restore me']);
});

test('tool result on a later page remains visible and uses only the returned forward cursor',async()=>{
  const h=await harness({pick:(items)=>items.find(i=>i.key==='more'),rpc:cmd=>cmd.cursor ?
    {messages:[{role:'toolResult',toolName:'read',toolCallId:'call-from-page-one',content:[{type:'text',text:'page two result'}]}],totalMessages:2} :
    {messages:[{role:'assistant',content:[{type:'toolCall',id:'call-from-page-one',name:'read',arguments:{}}]}],totalMessages:2,nextCursor:'opaque'}});
  await h.scope.run('pages');
  assert.deepEqual(h.calls.map(c=>c.cursor),[undefined,'opaque']);
  assert.ok(h.picks[1].some(x=>x.detail==='page two result' && x.label.includes('call-from-page-one')));
});

test('stale page after branching is not retried from another identity',async()=>{
  const h=await harness({pick:items=>items.find(i=>i.key==='more'),rpc:cmd=>{
    if (cmd.cursor) throw Object.assign(new Error('stale'),{code:'stale_cursor'});
    return {messages:[{role:'user',content:'start'}],totalMessages:2,nextCursor:'which-leaf'};
  }});
  await h.scope.run('pages');assert.deepEqual(h.calls.map(c=>c.cursor),[undefined,'which-leaf']);
  assert.match(h.notices.join(),/changed/i);
});

test('navigate cancelled by OMP does not install an editor draft; metadata siblings create no branch badge',async()=>{
  const u={id:'user-entry',type:'message',message:{role:'user',content:'original request'}};
  const leaf='assistant-entry';
  const h=await harness({warn:(_m,_o,yes)=>yes,pick:(items)=>items.find(i=>i.key==='navigate') ?? items.find(i=>i.description?.includes('user-entry')),rpc:cmd=>{
    if(cmd.type==='get_tree')return {tree:[{entry:u,children:[{entry:{id:'label-only',type:'label'},children:[]},{entry:{id:leaf,type:'message',message:{role:'assistant',content:'answer'}},children:[]}]}],leafId:leaf};
    if(cmd.type==='get_entries')return {entries:[],leafId:leaf};
    if(cmd.type==='navigate_tree')return {cancelled:true,editorText:'must not prefill'};
    throw Error('unexpected mutation');
  }});
  await h.scope.run('tree');
  assert.equal(h.picks[0].some(i=>i.description?.includes('branches')),false);
  assert.ok(h.picks[0].some(i=>i.description===leaf && i.label.includes('$(check)')));
  assert.deepEqual(h.calls.at(-1),{type:'navigate_tree',entryId:'user-entry'});assert.deepEqual(h.drafts,[]);
});

test('an early abort request is not reported as a cancelled summary when OMP navigates anyway',async()=>{
  let admit, finish;
  const submitted=new Promise(r=>admit=r), response=new Promise(r=>finish=r);
  const h=await harness({
    warn:(_m,_o,yes)=>yes,input:()=>'keep decisions',pick:items=>items.find(i=>i.key==='summary'),
    progress:(_options,work)=>work({report(){}},{}),
    rpc:cmd=>{
      if(cmd.type==='get_tree')return {leafId:'leaf',tree:[{entry:{id:'u',type:'message',message:{role:'user',content:'old'}},children:[]}]};
      if(cmd.type==='get_entries')return {leafId:'leaf',entries:[]};
      if(cmd.type==='navigate_tree'){admit();return response}
      if(cmd.type==='abort_branch_summary')return {};
      throw Error('unexpected command');
    },
  });
  const navigation=h.scope.run('tree','u');await submitted;
  await h.scope.run('abortSummary');
  await h.scope.run('abortSummary'); // even before the terminal result, only one abort is sent
  finish({cancelled:false,editorText:'returned by OMP'});await navigation;
  assert.deepEqual(h.calls.slice(-2),[{type:'navigate_tree',entryId:'u',summarize:true,customInstructions:'keep decisions'},{type:'abort_branch_summary'}]);
  assert.deepEqual(h.drafts,['returned by OMP']);assert.match(h.notices.join(),/completed.*despite|completed.*before/i);
});

test('pending fork cannot admit an upload or export against the successor; unchanged leaf retains draft generation',async()=>{
  let admit,finish,uploads=0;
  const submitted=new Promise(r=>admit=r), pending=new Promise(r=>finish=r);
  const h=await harness({share:()=>{uploads++;return `Share URL: ${link}`},destination:'/tmp/not-written.html',warn:(_m,_o,yes)=>yes,pick:items=>items.find(i=>i.key==='navigate'),rpc:cmd=>{
    if(cmd.type==='fork'){admit();return pending}
    if(cmd.type==='get_tree')return {leafId:'a',tree:[{entry:{id:'a',type:'message',message:{role:'assistant',content:'ok'}},children:[]}]};
    if(cmd.type==='get_entries')return {entries:[],leafId:'a'};
    return {cancelled:false};
  }});
  await h.scope.run('tree','a');assert.equal(h.session.generation,3);
  const fork=h.scope.run('fork');await submitted;await h.scope.run('share');await h.scope.run('exportHtml');
  finish({cancelled:true});await fork;assert.equal(uploads,0);assert.ok(!h.calls.some(c=>c.type==='export_html'));
});

test('overlapping private share confirmations and forks cannot publish twice or switch the confirmed target',async()=>{
  let show,approve,uploads=0;
  const shown=new Promise(r=>show=r), pending=new Promise(r=>approve=r);
  const h=await harness({share:()=>{uploads++;return `Share URL: ${link}`},warn:(prompt,_o,yes)=>{
    if(yes==='Upload session'){show();return pending}return yes;
  }});
  const first=h.scope.run('share');await shown;
  await h.scope.run('share');await h.scope.run('fork');assert.equal(uploads,0);assert.ok(!h.calls.some(c=>c.type==='fork'));
  approve('Upload session');await first;assert.equal(uploads,1);assert.equal(h.notices.filter(m=>m.startsWith('Upload the')).length,1);
});

test('manual UUID absent from the native catalog never reaches even the upload resolver',async()=>{
  const h=await harness({input:()=>two,warn:(_m,_o,yes)=>yes,pick:items=>items.find(x=>x.key==='id')??items.find(x=>x.key==='share'),cli:async()=>({stdout:`${one}\tlisted\n`})});
  await h.scope.run('saved');
  assert.deepEqual(h.commands.map(x=>x.args[0]),['__complete','__complete']);assert.match(h.notices.join(),/No upload was attempted/);
});

test('saved share refuses replacement header; real header shares the pinned snapshot once without exposing raw failure',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'share-header-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=join(dir,`fixture_${two}.jsonl`);const uploads=[];
  const h=await harness({warn:(_m,_o,yes)=>yes,pick:items=>items.find(x=>x.key===two)??items.find(x=>x.key==='share'),cli:async args=>{
    if(args[0]==='__complete')return {stdout:`${one}\tsame\n${two}\tsame\n`};
    if(args[0]==='render')return {stdout:'',stderr:`session  ${source}\n         300 B, 2 entries, 1 messages, 3 transcript rows @ 120x40\nopen     0.002 ms\n`};
    if(args[0]==='share'){uploads.push({path:args[1],header:JSON.parse((await readFile(args[1],'utf8')).split('\n')[0])});throw Error(`failed after upload ${link}`)}
    throw Error('unexpected command');
  }});
  for(const id of [one,two]){
    await writeFile(source,JSON.stringify({type:'session',id,cwd:'/origin'})+'\n');
    await h.scope.run('saved');assert.equal(uploads.length,id===two?1:0);
  }
  assert.equal(uploads[0].header.id,two);assert.notEqual(uploads[0].path,source);
  await assert.rejects(stat(uploads[0].path),{code:'ENOENT'});
  assert.doesNotMatch(h.notices.join(),new RegExp(secret));
});

test('summary and foreground command pages show native fields; full export uses a file not the bounded report',async()=>{
  const h=await harness({destination:'/tmp/transcript.txt',rpc:()=>({totalMessages:2,messages:[{role:'bashExecution',command:'list files',output:'fixture-output'},{role:'branchSummary',summary:'fixture-summary'}]}),cli:()=>({})});
  await h.scope.run('pages');assert.match(h.picks[0][0].detail,/list files/);assert.match(h.picks[0][0].detail,/fixture-output/);assert.match(h.picks[0][1].detail,/fixture-summary/);
  await h.scope.run('export');assert.deepEqual(h.commands[0].args,['stream-render',one,'/tmp/transcript.txt']);
});

// Opt in with the verified release executable. No prompt, shell, provider credentials, uploads or account.
const binary=process.env.OMP_RPC_SMOKE_BINARY;
test('isolated OMP: named session, durable entries/tree, forward pages and exported fixture HTML', {skip:!binary,timeout:30_000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-history-')), cwd=join(root,'project'), home=join(root,'home');
  const out=join(root,'fixture.html');
  let proc,closed,lines;
  try {
    await Promise.all([mkdir(home),mkdir(cwd)]);
    const timestamp='2026-11-19T10:00:00Z';
    const rows=Array.from({length:41},(_,i)=>({type:'message',id:`entry-${i}`,parentId:i?`entry-${i-1}`:null,timestamp,message:{role:'user',content:`isolated fixture turn ${i}`,timestamp:Date.parse(timestamp)+i}}));
    const agent=join(home,'agent');
    await mkdir(agent);await writeFile(join(agent,'models.yml'),'providers:\n  history-check:\n    auth: none\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    models:\n      - id: unused\n');
    const env={HOME:home,PI_CODING_AGENT_DIR:agent,PATH:'/usr/bin:/bin',CI:'1',TERM:'dumb'};
    const args=['--mode','rpc','--offline','--no-extensions','--model','history-check/unused','--no-title','--no-skills','--no-rules','--no-lsp','--no-prewalk'];
    const seed=spawnSync(resolve(binary),[...args,'--session-id',one],{cwd,env,input:'{"id":"seed","type":"get_state"}\n',encoding:'utf8',timeout:8000});
    assert.equal(seed.status,0,seed.stderr);
    const fixture=seed.stdout.trim().split('\n').map(line=>JSON.parse(line)).find(event=>event.id==='seed').data.sessionFile;
    await writeFile(fixture,[{type:'session',version:3,id:one,timestamp,cwd},...rows].map(row=>JSON.stringify(row)).join('\n')+'\n');
    proc=spawn(resolve(binary),[...args,'--resume',fixture],{cwd,env,stdio:['pipe','pipe','pipe']});
    closed=once(proc,'exit');let stderr='';proc.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-1200)});
    const watchdog=setTimeout(()=>proc.kill('SIGKILL'),15_000);closed.finally(()=>clearTimeout(watchdog));
    lines=createInterface({input:proc.stdout});const iter=lines[Symbol.asyncIterator]();
    const read=async pred=>{ for (;;) {const {value,done}=await iter.next();assert.ok(!done,`unexpected isolated OMP EOF: ${stderr}`);const event=JSON.parse(value);if(pred(event))return event} };
    await read(e=>e.type==='ready');
    let next=0;
    const rpc=async cmd=>{const id=String(++next);proc.stdin.write(JSON.stringify({...cmd,id})+'\n');const res=await read(e=>e.id===id && e.type==='response');assert.equal(res.success,true,res.error);return res.data};
    const h=await harness({rpc,pick:items=>items.find(x=>x.key==='more'),warn:(_m,_o,yes)=>yes,id:one,destination:out});
    await h.scope.run('rename','Offline fixture');assert.equal((await rpc({type:'get_state'})).sessionName,'Offline fixture');
    await h.scope.run('entries');await h.scope.run('tree');await h.scope.run('pages');
    assert.ok(h.picks.some(items=>items.some(i=>i.description?.includes('entry-40'))));
    assert.ok(h.picks.some(items=>items.some(i=>i.detail==='isolated fixture turn 40')));
    assert.ok(h.calls.some(c=>c.type==='get_messages_page' && c.cursor));
    await h.scope.run('exportHtml');
    const html=await readFile(out,'utf8');
    const payload=html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
    assert.ok(payload); const decoded=JSON.parse(Buffer.from(payload[1], 'base64').toString('utf8'));
    assert.match(JSON.stringify(decoded),/isolated fixture turn 40/);
    await h.scope.run('clear');
    const cleared=await rpc({type:'get_state'});
    assert.equal(cleared.sessionId,one);
    assert.equal(cleared.messageCount,0);
    assert.equal(cleared.sessionName,'Offline fixture');
    assert.ok(h.calls.some(c=>c.type==='clear_context'));
    assert.ok((await rpc({type:'get_entries'})).entries.some(e=>e.id==='entry-40'));
    await h.scope.run('newSession');
    const fresh=await rpc({type:'get_state'});assert.notEqual(fresh.sessionId,one);
    // Produce a saved fixture at OMP's own generated path. No guessed session directories.
    await rpc({type:'set_session_name',name:'Verified saved fixture'});proc.stdin.end();await closed;
    await writeFile(fresh.sessionFile,[{type:'session',version:3,id:fresh.sessionId,timestamp,cwd},...rows].map(row=>JSON.stringify(row)).join('\n')+'\n');
    const cli=async(exe,argv)=>{assert.ok(['render','__complete'].includes(argv[0]));return promisify(execFile)(exe,argv,{cwd,env,timeout:12_000})};
    const {withVerifiedSessionSnapshot}=await load('src/omp/sessionCatalog.ts',{},cli);
    let snapshotPath;
    await withVerifiedSessionSnapshot(resolve(binary),cwd,fresh.sessionId,{overlays:[]},async p=>{
      snapshotPath=p;assert.notEqual(p,fresh.sessionFile);assert.equal((await stat(p)).mode & 0o777,0o600);
      assert.equal(await readFile(p,'utf8'),await readFile(fresh.sessionFile,'utf8'));
    });
    await assert.rejects(stat(snapshotPath),{code:'ENOENT'});
  } finally {lines?.close(); if(proc){proc.kill('SIGKILL');await closed} await rm(root,{recursive:true,force:true});}
});
