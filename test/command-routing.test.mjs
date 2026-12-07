import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {createServer} from 'node:http';

const {outputFiles} = await build({entryPoints:['src/omp/commandCatalog.ts'], bundle:true, platform:'node', format:'esm', write:false});
const {resolveSlashCommand:route} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

test('a selected extension outranks an otherwise TUI-only spelling, but cannot run after removal or replacement', () => {
  const entry = {name:'plan',source:'extension',input:{hint:'arguments'}};
  const text='/plan  two\n words ';
  assert.deepEqual(route(text,[entry],entry,['plan']),{kind:'native',text,command:entry});
  for (const commands of [[],[{name:'plan',source:'custom'}]]) assert.equal(route(text,commands,entry,['plan']).kind,'unavailable');
  assert.equal(route('/usage', [entry], entry).kind,'unavailable');
  assert.equal(route('/plan',[],{name:'plan',source:'vscode'},['plan']).kind,'local');
});

test('literal-space command grammars accept multiline and tab delimiters without rewriting the argument body',()=>{
  for(const source of ['extension','custom','mcp_prompt','file']){
    const entry={name:'catalog:fixture',source};
    for(const [input,wire] of [
      ['/catalog:fixture\narg\n  body','/catalog:fixture arg\n  body'],
      ['/catalog:fixture\t  arg ','/catalog:fixture   arg '],
      ['/catalog:fixture\n\n@file','/catalog:fixture \n@file'],
    ]) assert.deepEqual(route(input,[entry],entry),{kind:'native',command:entry,text:wire});
  }
});

test('a stale selected VS Code action cannot run after a native command claims its spelling or alias',()=>{
  const selected={source:'vscode',name:'plan'};
  for(const native of [{name:'plan',source:'extension'},{name:'make-plan',aliases:['plan'],source:'builtin'}]){
    assert.equal(route('/plan',[native],selected,['plan']).kind,'unavailable');
    assert.deepEqual(route('/plan',[native],undefined,['plan']),{kind:'native',text:'/plan',command:native});
  }
});

test('native aliases and colon syntax resolve their owner; exact namespaced skills retain their original arguments', () => {
  const model={name:'model',source:'builtin',aliases:['models']}, share={name:'share',source:'builtin'}, skill={name:'skill:unit',source:'skill'};
  for(const [text,entry] of [['/models:vendor/model',model],['/share:any',share],['/share\nignore',share],['/skill:unit  a\n b  ',skill]]) {
    assert.deepEqual(route(text,[skill,share,model]),{kind:'native',command:entry,text});
  }
  for(const text of ['/cd:tmp','/guided-goal x','/record','/skill:missing','/share','/approval','/cmd pwd','/mode plan']) assert.equal(route(text,[]).kind,'unavailable',text);
  for(const text of ['explain /cd','/a/path is an example','ordinary prose']) assert.equal(route(text,[]).kind,'text',text);
});

// Only the verified OMP executable is supplied from outside. All configuration,
// skills, plugins, provider traffic, credentials and session data are isolated.
test('isolated OMP: selected extension, installed skill, live catalog and session controls', {skip:!process.env.OMP_PARITY_BINARY,timeout:25_000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'omp-catalog-')), agent=join(home,'agent'), cwd=join(home,'project');
  let child, exited, captured='';
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    captured=body;
    const chunk={id:'fixture-call',object:'chat.completion.chunk',created:1,model:'offline',choices:[{index:0,delta:{role:'assistant',content:'Fixture reply'},finish_reason:null}]};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
  });
  try {
    server.listen(0,'127.0.0.1');await once(server,'listening');
    await Promise.all([mkdir(agent),mkdir(cwd)]);
    const skillDir=join(agent,'skills','parity-check');
    await mkdir(skillDir,{recursive:true});
    await writeFile(join(skillDir,'SKILL.md'),'---\nname: parity-check\ndescription: Offline fixture skill.\n---\nWhen invoked mention the CATALOG_PROBE_914 marker.');
    await writeFile(join(agent,'models.yml'),`providers:\n  parity-local:\n    auth: none\n    baseUrl: http://127.0.0.1:${server.address().port}/v1\n    api: openai-completions\n    models:\n      - id: offline\n        name: Offline fixture\n        contextWindow: 131072\n`);
    const ext=join(cwd,'fixture.mjs'),marker=join(cwd,'seen');
    await writeFile(ext,`import {writeFileSync} from 'node:fs';\nexport default pi=>pi.registerCommand('plan',{description:'Fixture command',handler:async args=>writeFileSync(${JSON.stringify(marker)},args)});`);
    child=spawn(resolve(process.env.OMP_PARITY_BINARY),['--mode','rpc','--trusted-extension',ext,'--offline','--model','parity-local/offline','--no-prewalk','--no-lsp','--no-title','--no-rules','--no-context-files'],{
      cwd,env:{HOME:home,PI_CODING_AGENT_DIR:agent,PI_TEST_RUNTIME:'1',PATH:'/usr/bin:/bin',TERM:'dumb',CI:'1'},stdio:['pipe','pipe','pipe'],
    });
    exited=once(child,'exit');t.signal?.addEventListener('abort',()=>child.kill('SIGKILL'),{once:true});
    let stderr='';child.stderr.on('data',s=>{stderr=(stderr+s).slice(-2000)});
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator](),observed=[];
    const until=async pred=>{for(;;){const {done,value}=await lines.next();assert.ok(!done,stderr);const frame=JSON.parse(value);observed.push(frame);if(pred(frame))return frame;}};
    await until(f=>f.type==='ready');
    let n=0;
    const rpc=async(command)=>{const id=String(++n);child.stdin.write(JSON.stringify({...command,id})+'\n');const r=await until(f=>f.type==='response'&&f.id===id);assert.equal(r.success,true,r.error);return r.data;};
    const {commands}=await rpc({type:'get_available_commands'});
    const plan=commands.find(c=>c.name==='plan'&&c.source==='extension'), skill=commands.find(c=>c.name==='skill:parity-check'&&c.source==='skill');
    assert.ok(plan,'extension collision must be advertised');assert.ok(skill,'installed skill must be advertised');
    const applied=route('/plan\ntwo\n words',commands,plan);
    assert.equal(applied.kind,'native');await rpc({type:'prompt',message:applied.text});
    assert.equal(await readFile(marker,'utf8'),'two\n words');assert.equal(captured,'');
    const stats=route('/stats',commands);
    assert.equal(stats.kind,'native');assert.equal((await rpc({type:'prompt',message:stats.text})).agentInvoked,false);
    assert.ok(observed.some(f=>f.type==='command_output'&&f.text));
    const {rows}=await rpc({type:'get_model_picker',query:'parity-local/',limit:10});
    assert.ok(rows.some(r=>r.provider==='parity-local'&&r.id==='offline'));
    const runSkill=route('/skill:parity-check  exact wording',commands,skill);
    assert.equal(runSkill.kind,'native');await rpc({type:'prompt',message:runSkill.text});
    if(!observed.some(f=>f.type==='prompt_result'&&f.id===String(n)))await until(f=>f.type==='prompt_result'&&f.id===String(n));
    assert.match(captured,/CATALOG_PROBE_914/);assert.match(captured,/exact wording/);
    // OMP reloads skills/commands, not extension modules. Remove an actual reloadable contribution.
    await rm(skillDir,{recursive:true});
    await rpc({type:'prompt',message:'/reload-plugins'});
    const fresh=(await rpc({type:'get_available_commands'})).commands;
    assert.equal(route('/skill:parity-check',fresh,skill).kind,'unavailable');
    assert.ok(observed.some(f=>f.type==='available_commands_update'&&!f.commands.some(c=>c.name===skill.name)));
    assert.deepEqual((await rpc({type:'get_subagents'})).subagents,[]);
    for(const level of ['progress','events','off'])assert.equal((await rpc({type:'set_subagent_subscription',level})).level,level);
    const phases=[{name:'Phase A',tasks:[{content:'Test fixture',status:'pending'}]}];
    assert.deepEqual((await rpc({type:'set_todos',phases})).todoPhases,phases);
    assert.deepEqual((await rpc({type:'get_state'})).todoPhases,phases);
    assert.equal((await rpc({type:'goal',op:'get'})).goal,null);
    assert.deepEqual((await rpc({type:'get_btw_history'})).records,[]);
  }finally{if(child){child.kill('SIGKILL');await exited;}server.closeAllConnections();server.close();await rm(home,{recursive:true,force:true});}
});
