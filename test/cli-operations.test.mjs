import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test, before, after } from 'node:test';
import { build } from 'esbuild';

// Only the native picker is simulated. All process boundaries run an actual executable.
const dir = await mkdtemp(path.join(tmpdir(), 'omp operator ; '));
const binary = path.join(dir, 'omp $ literal');
const trace = path.join(dir, 'trace');
const state = { args: [], trusted: true, version: 'omp/19.4.7', pick: undefined, values: [], confirm: 'Run', messages: [], reports: [] };
let runOmpCli, renderOmpToFile, captureCliScope, showOperatorActions;
const vscode = {
  workspace: { get isTrusted(){ return state.trusted; }, getConfiguration: () => ({get: (key,def) => key==='extraArgs' ? state.args : key==='profile' ? state.profile : def}) },
  Uri: {file: fsPath => ({fsPath,scheme:'file'})}, QuickPickItemKind: {Separator:-1}, ProgressLocation: {Notification:15},
  env: {clipboard: {writeText: async s => {state.copied=s;}}},
  window: {
    showQuickPick: async items => { if(typeof items[0]==='string') return state.values.shift(); return items.find(item=>item.label===state.pick); },
    showInputBox: async () => state.values.shift(), showOpenDialog: async () => state.values.length ? [vscode.Uri.file(state.values.shift())] : undefined,
    showSaveDialog: async () => state.values.length ? vscode.Uri.file(state.values.shift()) : undefined,
    showWarningMessage: async (s,opts,...choices) => {state.messages.push(s,opts?.detail ?? '');return state.confirm==='Run' ? choices[0] : undefined;},
    showInformationMessage: async (s,...choices) => {state.messages.push(s);return state.copy ? choices.find(c=>c==='Copy link') : undefined;},
    showErrorMessage: async s => {state.messages.push(s);},
    createOutputChannel: () => ({clear(){},appendLine(s){state.reports.push(s);},show(){}}),
    withProgress: async (_opts, fn) => fn({}, {isCancellationRequested:state.cancelProgress===true,onCancellationRequested:()=>({dispose(){}})})
  }
};
before(async () => {
  const program = `#!${process.execPath}
const fs=require('node:fs');
const argv=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(argv)+'\\n');
if(argv.at(-1)==='--version'){console.log(fs.readFileSync('version','utf8'));return;}
if(argv.includes('share')){if(argv.includes('--gist')){console.log('Share URL: https://example.test/s#private-control');return;}console.log(JSON.stringify({files:process.env.PI_CONFIG_FILES,origin:process.env.PI_SESSION_ORIGIN}));return;}
if(argv.includes('models')&&argv.includes('ls')&&fs.existsSync('model-warning')){console.error('Warning: models.yml validation failed — the entries named below were skipped\\nprivate config detail');console.log(JSON.stringify({models:[{id:'healthy-model'}]}));return;}
if(argv.includes('marketplace')&&argv.includes('list')){console.log('Configured Marketplaces:\\n\\n  official  https://user:PRIVATE@example.test/repo?key=PRIVATE#PRIVATE');return;}
if(argv.includes('ps')&&argv.includes('list')){console.log(JSON.stringify({reports:[{scope:{kind:'global'},units:[{id:'s1',label:'compiler',state:'ready',command:'secret-cmd',readyMatch:'secret-match'}]}]}));return;}
if(argv.includes('session')&&argv.includes('pack')){console.error('warning: 3 referenced blob(s) are missing from the local blob store and were not packed; those images will not load after unpacking.');return;}
if(argv.includes('session')&&argv.includes('unpack')){console.error('The local copy of this session diverged; unpacked as a fork (a-fake-id).');return;}
if(argv.includes('render')&&fs.existsSync('render-mode')){process.stdout.write('x'.repeat(9*1024*1024),()=>process.exit(fs.readFileSync('render-mode','utf8')==='ok'?0:3));return;}
if(argv.includes('tree-test')){require('node:child_process').spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync('tree-effect','late'),350)"],{stdio:'ignore'});fs.writeFileSync('tree-started','');setTimeout(()=>{},60000);return;}
if(argv.includes('fail')||argv.includes('publish')){console.error('private=do-not-print');process.exit(9);}
if(argv.includes('large')){process.stdout.write('x'.repeat(12*1024*1024));return;}
if(argv.includes('hang')){setTimeout(()=>{},60000);return;}
if(argv.includes('link')){console.log('https://example.test/c#private-control');return;}
if(argv.includes('lease')){console.log('not a lease');return;}
if(argv.includes('agents')&&argv.includes('--dir')){const dir=argv[argv.indexOf('--dir')+1],file=require('node:path').join(dir,'scout.md');fs.writeFileSync(file,'Fixture definition');console.log(JSON.stringify({targetDir:dir,total:1,written:[file],skipped:[]}));return;}
if(argv.includes('config')&&argv.includes('list')){console.log(JSON.stringify({'theme.scale':{value:1,type:'number',description:'Scale'},'credential':{type:'string',description:'Password',redacted:true},'env':{type:'record',value:{PASSWORD:'do-not-view'},description:'Environment'}}));return;}
console.log(JSON.stringify(argv));`;
  await writeFile(binary, program, {mode:0o700});
  const bundled=await build({entryPoints:['src/omp/cliOperations.ts','src/chat/operatorActions.ts'],bundle:true,write:false,outdir:'out',platform:'node',format:'cjs',external:['vscode'],logLevel:'silent'});
  const req=createRequire(import.meta.url);
  const loaded=bundled.outputFiles.map(file=>{const module={exports:{}};new Function('module','exports','require',file.text)(module,module.exports,id=>id==='vscode'?vscode:req(id));return module.exports;});
  ({runOmpCli,renderOmpToFile,captureCliScope}=loaded[0]); ({showOperatorActions}=loaded[1]);
});
after(()=>rm(dir,{force:true,recursive:true}));
async function reset(pick,values=[]){Object.assign(state,{args:[],profile:undefined,trusted:true,pick,values:[...values],confirm:'Run',messages:[],reports:[],copy:false,copied:undefined});await writeFile(trace,'');await writeFile(path.join(dir,'version'),'omp/19.4.7');}
const calls = async () => (await readFile(trace,'utf8')).trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
const run = args => runOmpCli(binary,args,dir);
const pick = () => showOperatorActions(binary,dir);

test('literal operands survive spaces and shell metacharacters; only session profile survives',async()=>{
  await reset();state.args=['--model','acp','--system-prompt','--profile','ignored','--profile=work','--yolo','--','--profile=wrong'];
  const operand=path.join(dir,'a b;$(echo unsafe)');assert.deepEqual(JSON.parse((await run(['read',operand])).stdout),['--profile','work','read',operand]);
});
test('unknown verb, cancelled picker, untrusted workspace never spawn',async()=>{
  await reset();await assert.rejects(run(['marketplace','add','bad']));await pick();state.trusted=false;await assert.rejects(run(['usage','--json']));assert.deepEqual(await calls(),[]);
});
test('old binary never receives a new verb as a launch prompt',async()=>{
  await reset();await writeFile(path.join(dir,'version'),'omp/19.4.6');await assert.rejects(run(['read','x']),/19\.4\.7/);assert.deepEqual(await calls(),[['--version']]);
});
test('nonzero exit, oversized output and cancellation reject without exposing stderr',async()=>{
  await reset();await assert.rejects(run(['read','fail']),e=>/9/.test(e.message)&&!e.message.includes('do-not-print'));await assert.rejects(run(['read','large']),/limit|large/i);
  const abort=new AbortController();const pending=runOmpCli(binary,['read','hang'],dir,abort.signal);setTimeout(()=>abort.abort(),100);await assert.rejects(pending,/cancel|abort/i);
});
test('publish previews target, cancellation stops launch, lost reply is not retried',async()=>{
  await reset('skill publish',[dir]);state.confirm='cancel';await pick();assert.deepEqual(await calls(),[]);
  state.confirm='Run';state.values.push(dir);await pick();assert.ok(state.messages.join(' ').includes(dir));assert.deepEqual(await calls(),[['--version'],['skill','publish',dir]]);assert.ok(!state.messages.join().includes('do-not-print'));
});
test('listing saved resets cannot spend one; flag-shaped target cannot become a new option',async()=>{
  await reset('usage reset · list');await pick();assert.deepEqual((await calls()).at(-1),['usage','reset','--json','--redact']);
  await reset('skill search',['--allow-secrets']);await pick();assert.deepEqual(await calls(),[]);
});
test('typed capability link stays out of messages and reports; copying requires explicit choice',async()=>{
  await reset('collab link · control',['pid-1']);await pick();assert.equal(state.copied,undefined);assert.ok(![...state.messages,...state.reports].join().includes('private-control'));
  state.copy=true;state.values.push('pid-1');await pick();assert.equal(state.copied,'https://example.test/c#private-control');
});
test('malformed lease result is an error rather than a free session',async()=>{
  await reset('session lease',['-an-id']);await pick();assert.deepEqual((await calls()).at(-1),['session','lease','--json','--','-an-id']);assert.match(state.messages.join(),/lease/i);assert.equal(state.reports.length,0);
});

test('dedicated profile applies to history and operators; overlays reach config reads, never maintenance',async()=>{
  await reset();state.profile='selected';state.args=['--config','/overlay with spaces.yml','--yolo'];
  await run(['config','list','--json']);assert.deepEqual((await calls()).at(-1),['--profile','selected','config','list','--json','--config','/overlay with spaces.yml']);
  await run(['__complete','sessions']);assert.deepEqual((await calls()).at(-1),['--profile','selected','__complete','sessions']);
  state.args.push('--profile','override');await run(['config','path']);assert.deepEqual((await calls()).at(-1),['--profile','override','config','path']);
});
test('settings are chosen by native type; compound values and credential keys never reach output or config get',async()=>{
  await reset('config list · effective');await pick();assert.match(state.reports.join(),/theme\.scale/);assert.ok(!state.reports.join().includes('do-not-view'));
  await reset('config set',['theme.scale','3']);await pick();assert.deepEqual((await calls()).at(-1),['config','set','theme.scale','3','--json']);
  await reset();await assert.rejects(run(['config','get','credential','--json']));assert.ok(!(await calls()).some(a=>a.includes('get')));
});
test('advanced targets map to scoped fixed argv; previews cannot mutate and external shells never launch',async()=>{
  for(const [label,values,want] of [
    ['plugin upgrade · preview all',[],['plugin','upgrade','--dry-run']],
    ['worktree clear · all preview',[],['worktree','clear','--all','--dry-run','--json']],
    ['plugin uninstall · project marketplace',['foo@bar'],['plugin','uninstall','foo@bar','--scope','project']],
    ['session unpack',['/a b.tar','/dest;foo'],['session','unpack','/a b.tar','--cwd','/dest;foo']],
    ['agents unpack · project',[],['agents','unpack','--project','--json']],
    ['ps send · signal',['server','SIGINT'],['ps','send','server','--signal','SIGINT','--json']],
  ]){await reset(label,values);await pick();assert.deepEqual((await calls()).at(-1),want,label);}
  for(const label of ['bash','auth export/import/key','stream','stats · dashboard','browser-relay native-host']){
    await reset(label);await pick();assert.deepEqual(await calls(),[]);assert.ok(state.messages.some(Boolean),label);
  }
});

test('slash shorthands exclude unrelated actions; agent catalog uses a temporary export, not user/project installation',async()=>{
  for(const [initial,label,want] of [['settings','config list · project',['config','list','--json','--scope','project']],['skills','skill list',['skill','list','--json']]]){
    await reset('commit');await showOperatorActions(binary,dir,initial);assert.deepEqual(await calls(),[]);
    state.pick=label;await showOperatorActions(binary,dir,initial);assert.deepEqual((await calls()).at(-1),want);
  }
  await reset('agents · bundled catalog');await showOperatorActions(binary,dir,'agents');const argv=(await calls()).at(-1);
  assert.deepEqual(argv.slice(0,3),['agents','unpack','--dir']);assert.equal(argv[4],'--json');assert.ok(state.reports.join().includes('scout'));await assert.rejects(readFile(path.join(argv[3],'scout.md')),{code:'ENOENT'});
});

test('known patch releases allow only the exact saved-UUID recovery grammar, never publication, files or custom URIs',async()=>{
  const id='11223344-5566-7788-99aa-bbccddeeff00';
  const preview=`session://${id}?turns=-3,-1&detail=brief&budget=4000`;
  for(const version of ['19.4.5','19.4.6']){
    await reset();state.args=['--profile','work'];await writeFile(path.join(dir,'version'),`omp/${version}`);
    for(const argv of [['__complete','sessions'],['session','lease','--json','--',id],['read','session://'],['read',preview],['render',id,'--plain']]){
      await run(argv);assert.deepEqual((await calls()).at(-1),['--profile','work',...argv]);
    }
    for(const argv of [['share',id],['render','private.jsonl','--plain'],['render','1234','--plain'],['read',`session://${id};https://other.example`],['read','session://\\n'],['read',`session://${id}?turns=-3,-1&detail=brief&budget=4001`],['session','lease','--json','--','../private'],['__complete','models','--','abc'],['config','path'],['session','moved',id,'--to','abc']]){
      const previous=(await calls()).length;await assert.rejects(run(argv));assert.ok((await calls()).slice(previous).every(a=>a.join(' ')==='--version'));
    }
  }
  await assert.rejects(run(['read',`session://${id}`]),/19\.4\.7/);
  await writeFile(path.join(dir,'version'),'omp/19.4.4');await assert.rejects(run(['__complete','sessions']),/19\.4\.7/);
});

test('saved-share policy paths retain launch ordering, while an unrepresentable path cannot publish',async()=>{
  await reset();const prior=process.env.PI_CONFIG_FILES,newCwd=path.join(dir,'switched');await mkdir(newCwd);await writeFile(path.join(newCwd,'version'),'omp/19.4.7');const file=path.join(newCwd,'saved.jsonl');try {
    process.env.PI_CONFIG_FILES='env first.yml';const scope=captureCliScope(dir,{profile:'work',extraArgs:['--config','relative share.yml','--config','final.yml']});
    process.env.PI_CONFIG_FILES='changed.yml';
    const out=JSON.parse((await runOmpCli(binary,['share',file],newCwd,undefined,scope)).stdout);
    assert.equal(out.files,[...['env first.yml','relative share.yml','final.yml'].map(x=>path.join(dir,x))].join(path.delimiter));
    assert.equal(out.origin,'chrome');
    const previous=(await calls()).length;await assert.rejects(runOmpCli(binary,['share',file],newCwd,undefined,{...scope,overlays:[`bad${path.delimiter}name.yml`]}),/overlay/i);
    assert.ok(!(await calls()).slice(previous).some(a=>a.includes('share')));
  } finally { if(prior===undefined) delete process.env.PI_CONFIG_FILES; else process.env.PI_CONFIG_FILES=prior; }
});
test('full-file export streams beyond preview limit, preserving previous contents if OMP fails',async()=>{
  await reset();const id='11223344-5566-7788-99aa-bbccddeeff00',dest=path.join(dir,'export file.txt'),mode=path.join(dir,'render-mode'),scope={profile:'work',overlays:[]};
  try {await writeFile(mode,'ok');await renderOmpToFile(binary,id,dir,dest,scope);assert.equal((await stat(dest)).size,9*1024*1024);assert.deepEqual((await calls()).at(-1),['--profile','work','render',id,'--plain']);
    await writeFile(mode,'fail');await writeFile(dest,'keep');await assert.rejects(renderOmpToFile(binary,id,dir,dest,scope),/code 3/);assert.equal(await readFile(dest,'utf8'),'keep');
    await assert.rejects(renderOmpToFile(binary,'../file',dir,dest,scope));assert.ok(!(await readdir(dir)).some(s=>s.includes('.omp-render-')));
  }finally{await rm(mode,{force:true});}
});
test('operator projections omit private URIs and process commands; safe native transfer outcomes survive',async()=>{
  await reset('plugin marketplace list');await pick();assert.match(state.reports.join(),/official/);assert.doesNotMatch(state.reports.join(),/PRIVATE|https:/);
  await reset('ps list · all');await pick();assert.match(state.reports.join(),/compiler/);assert.doesNotMatch(state.reports.join(),/secret-/);
  await reset('session pack',['session.jsonl','archive.tar']);await pick();assert.match(state.reports.join(),/3 referenced blob/i);
  await reset('session unpack',['archive.tar',dir]);await pick();assert.match(state.reports.join(),/fork/i);
  await reset('skill deprecate',['@alice/pdf-tools@>=1.0.0 <2.0.0','use stable']);await pick();assert.deepEqual((await calls()).at(-1),['skill','deprecate','@alice/pdf-tools@>=1.0.0 <2.0.0','use stable']);
});
test('scope pairs native env fallback with discovery restrictions, confirms real update target and cancels config discovery',async()=>{
  await reset();const previous={pi:process.env.PI_PROFILE,omp:process.env.OMP_PROFILE,root:process.env.PI_CODING_AGENT_DIR};
  try{delete process.env.OMP_PROFILE;process.env.PI_PROFILE='team';process.env.PI_CODING_AGENT_DIR='/ignored-agent-root';
    const scope=captureCliScope(dir,{extraArgs:['--no-extensions']});state.pick='update · plugins';state.confirm='cancel';await showOperatorActions(binary,dir,undefined,scope);
    assert.match(state.messages.join(),/Profile: team/);assert.doesNotMatch(state.messages.join(),/ignored-agent-root/);assert.match(state.messages.join(),/outdated marketplace plugins/i);
    for(const argv of [['models','ls','--kind','all','--json'],['usage','--json']]){await runOmpCli(binary,argv,dir,undefined,scope);assert.ok((await calls()).at(-1).includes('--no-extensions'));}
    process.env.OMP_PROFILE='';state.messages=[];await pick();assert.match(state.messages.join(),/Profile: default/);
    await reset('config get');state.cancelProgress=true;await pick();assert.deepEqual(await calls(),[]);assert.match(state.messages.join(),/cancel/i);
  }finally{state.cancelProgress=false;for(const [k,v] of [['PI_PROFILE',previous.pi],['OMP_PROFILE',previous.omp],['PI_CODING_AGENT_DIR',previous.root]]){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});
test('cancellation kills a launched installer child before it can perform a delayed write',{skip:process.platform==='win32'},async()=>{
  await reset();const abort=new AbortController(),started=path.join(dir,'tree-started');const pending=runOmpCli(binary,['read','tree-test'],dir,abort.signal);
  const rejected=assert.rejects(pending,/cancel/i);for(let i=0;i<200;i++){if(await access(started).then(()=>true,()=>false))break;await new Promise(r=>setTimeout(r,5));}
  await access(started);abort.abort();await rejected;await new Promise(r=>setTimeout(r,450));await assert.rejects(access(path.join(dir,'tree-effect')),{code:'ENOENT'});
});

test('saved file share verifies the actual header before consent and never re-resolves a filename or ID',async()=>{
  const id='11223344-5566-7788-99aa-bbccddeeff00',file=path.join(dir,'selected.jsonl');
  const prior=process.env.PI_CONFIG_FILES;process.env.PI_CONFIG_FILES=path.delimiter;
  try {
    await reset('share · gist',[file]);await writeFile(file,'not a journal\n');await pick();assert.deepEqual(await calls(),[]);
    await writeFile(file,JSON.stringify({type:'session',id,cwd:dir})+'\n');await reset('share · gist',[file]);state.confirm='cancel';await pick();assert.deepEqual(await calls(),[]);assert.match(state.messages.join(),new RegExp(id));
    await reset('share · gist',[file]);await pick();const share=(await calls()).filter(a=>a.includes('share'));assert.equal(share.length,1);assert.notEqual(share[0][1],file);assert.ok(path.isAbsolute(share[0][1]));await assert.rejects(access(share[0][1]),{code:'ENOENT'});
    await assert.rejects(run(['share',id]),/unsafe/);assert.doesNotMatch(state.messages.join()+state.reports.join(),/private-control/);
  } finally {if(prior===undefined)delete process.env.PI_CONFIG_FILES;else process.env.PI_CONFIG_FILES=prior;}
});
test('unknown launch dotenv overlays fail closed even if the source disappears before saved share',async()=>{
  await reset();const prior=process.env.PI_CONFIG_FILES,file=path.join(dir,'.env');delete process.env.PI_CONFIG_FILES;
  try {await writeFile(file,'PI_CONFIG_FILES=unknown.yml\n');const scope=captureCliScope(dir,{extraArgs:['--config','explicit.yml']});
    await scope.unknownShareOverlays;await rm(file);await assert.rejects(runOmpCli(binary,['share',path.join(dir,'snapshot.jsonl')],dir,undefined,scope),/Nothing was uploaded/);
    assert.ok(!(await calls()).some(a=>a.includes('share')));
  }finally{await rm(file,{force:true});if(prior!==undefined)process.env.PI_CONFIG_FILES=prior;}
});

test('19.4.8 retains audited commands while a future release cannot receive them as a launch prompt',async()=>{
  const marker=path.join(dir,'model-warning');
  try {
    await reset('models ls');await writeFile(marker,'1');await writeFile(path.join(dir,'version'),'omp/19.4.8');
    await pick();assert.deepEqual((await calls()).at(-1),['models','ls','--kind','all','--json']);
    assert.match(state.reports.join(),/healthy-model/);assert.match(state.reports.join(),/invalid entries.*skipped/i);assert.doesNotMatch(state.reports.join(),/private config detail/);
    await run(['usage','accounts','--json']);assert.deepEqual((await calls()).at(-1),['usage','accounts','--json']);
    await reset();await writeFile(path.join(dir,'version'),'omp/19.4.9');await assert.rejects(run(['usage','accounts','--json']),/audited|19\.4\.8/);assert.deepEqual(await calls(),[['--version']]);
  }finally{await rm(marker,{force:true});}
});
test('19.4.8 browser restart is explanation-only and cannot reach the CLI or fall back to install',async()=>{
  await reset('browser-relay chill');await pick();assert.match(state.messages.join(),/restart/i);assert.match(state.messages.join(),/debugging/i);
  assert.deepEqual(await calls(),[]);await assert.rejects(run(['browser-relay','chill']),/unsafe/);assert.deepEqual(await calls(),[]);
});
