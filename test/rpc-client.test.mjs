import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const tmp = await mkdtemp(join(tmpdir(), 'omp-rpc-test-'));
// OMP's isolated broker can still close sqlite/lock files briefly after the
// direct CLI exits. fs.rm retries transient ENOTEMPTY/EBUSY, not arbitrary errors.
after(() => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
const bundle = join(tmp, 'client.mjs');
await build({ entryPoints: [fileURLToPath(new URL('../src/omp/rpcClient.ts', import.meta.url))], outfile: bundle,
  platform: 'node', target: 'node18', format: 'esm', bundle: true });
const { OmpRpcClient } = await import(pathToFileURL(bundle));
const ready = { type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864, supportsBashExcludeFromContext: true };

// Real OS pipes, with the peer controlling arrival order and the bytes (including malformed bytes) on stdout.
async function peer(t, handler, options = {}, handshake = '') {
  const cwd = await mkdtemp(join(tmp, 'project-'));
  const executable = join(cwd, 'peer.cjs');
  await writeFile(executable, `#!${process.execPath}\nconst {createInterface}=require('node:readline');
    const write=o=>process.stdout.write(JSON.stringify(o)+'\\n'); let state, version=1;
    const reply=(q,data)=>write({type:'response',command:q.type,id:q.id,success:true,data});
    const argv=process.argv.slice(2);
    const rl=createInterface({input:process.stdin}); write(${JSON.stringify({ ...ready, ...(options.ready ?? {}) })});
    rl.on('line',line=>{const q=JSON.parse(line); ${handshake}
      if(q.type==='negotiate_protocol') {version=q.protocolVersion;reply(q,{protocolVersion:version});return;}
      if(q.type==='set_event_filter') {reply(q,{events:q.events,messageUpdates:q.messageUpdates});return;}
      ${handler}
    });
    rl.on('close',()=>setTimeout(()=>write({type:'notice',text:'drained after EOF'}),15));`, { mode: 0o700 });
  const client = new OmpRpcClient({ ompPath: executable, cwd, workspaceTrusted: true, ...options });
  t.after(() => client.dispose());
  return client;
}

test('reports the real handshake and sends requests only on a negotiated fresh session', async t => {
  const id = randomUUID();
  const client = await peer(t, `if(q.type==='get_state')reply(q,{version,argv,ids:typeof q.id});`, {freshSessionId:id,profile:'work'});
  await Promise.all([client.start(), client.start()]);
  const state = await client.call({type:'get_state'});
  assert.deepEqual(client.readyInfo, ready);
  assert.equal(client.deltaProjection, true);
  assert.equal(state.version, 2);
  assert.equal(state.ids, 'string');
  assert.equal(state.argv[0], 'launch'); // Leading launch flags alone do not pin native subcommand dispatch.
  for (const [flag,value] of [['--mode','rpc-ui'],['--profile','work'],['--session-id',id]])
    assert.equal(state.argv[state.argv.indexOf(flag)+1], value);
});

test('extraArgs never supply positional prompts, command dispatch, or unscoped operations', async t => {
  for(const extraArgs of [['config','set','autoResume','true'],['--offline','oops'],['@private.txt'],['-'],['--custom','bare-prompt'],['--plan','--continue']]) {
    const client=await peer(t,'',{extraArgs});
    await assert.rejects(client.start(), /extraArgs/i);
  }
});

test('native option values may look like managed flags; repeatable options and inline extension values survive', async t => {
  const client=await peer(t, `reply(q,argv);`, {extraArgs:['--system-prompt','--continue','--skill','first','--skill=second','--custom=config']});
  await client.start();
  // Assert the actual option values, independent of --flag value vs. --flag=value spelling.
  const argv=(await client.getState()).flatMap(arg=>arg.startsWith('--')&&arg.includes('=')?arg.split(/=(.*)/s).slice(0,2):[arg]);
  assert.deepEqual(argv.slice(argv.indexOf('--system-prompt')), ['--system-prompt','--continue','--skill','first','--skill','second','--custom','config']);
});

test('explicit fork targets the chosen source, with its own confirmed destination ID', async t => {
  const source=randomUUID(), dest=randomUUID();
  const client=await peer(t, `if(q.type==='get_state'){
    const selected=argv.includes('--fork')&&!argv.includes('--resume')&&!argv.includes('--continue');
    reply(q,{source:selected?argv[argv.indexOf('--fork')+1]:null,sessionId:argv[argv.indexOf('--session-id')+1]});}`,
    {forkSessionId:source,freshSessionId:dest});
  await client.start();
  assert.deepEqual(await client.getState(),{source,sessionId:dest});
  for(const other of [{}, {freshSessionId:dest,resumeSessionId:source}, {freshSessionId:dest,continueLastSession:true}]) {
    const invalid=new OmpRpcClient({cwd:tmp,ompPath:'not-to-be-executed',workspaceTrusted:true,forkSessionId:source,...other});
    await assert.rejects(invalid.start(), /fork/i);
  }
});

test('does not infer delta support from a successful filter response without the mode echo', async t => {
  const client = await peer(t, '', {}, `if(q.type==='set_event_filter'){reply(q,{events:null});return;}`);
  await client.start();
  assert.equal(client.deltaProjection, false);
});

test('an untrusted workspace cannot start its configured executable', async () => {
  const client = new OmpRpcClient({ompPath: 'not-to-be-executed', cwd: tmp, workspaceTrusted:false});
  await assert.rejects(client.start(), /trust/i);
});

test('launch refuses to let extra arguments change the managed workspace, session or approval policy', async () => {
  for (const flag of ['--session-id=other','--cwd','--mode=rpc','--alias','--continue','--auto-approve','--approval-mode=yolo','--yolo','-y']) {
    const client=new OmpRpcClient({ompPath:'not-to-be-executed',cwd:tmp,workspaceTrusted:true,extraArgs:[flag]});
    await assert.rejects(client.start(), /extraArgs/i);
  }
});

test('startup preserves the native reason for refusing to resume', async () => {
  const exe=join(tmp,'refuse-resume.cjs');
  await writeFile(exe, `#!${process.execPath}\nconsole.error('session lease is held by another process');process.exitCode=1;`, {mode:0o700});
  const client=new OmpRpcClient({ompPath:exe,cwd:tmp,workspaceTrusted:true,resumeSessionId:randomUUID()});
  await assert.rejects(client.start(), /session lease is held by another process/);
});

test('startup dialogs can be answered while ordinary requests wait for readiness', async t => {
  const client=await peer(t, `reply(q,'should not have been admitted');`, {}, `
    if(q.type==='negotiate_protocol'){state=q;write({type:'extension_ui_request',method:'confirm',id:'startup',title:'Resume?'});return;}
    if(q.type==='extension_ui_response'&&q.id==='startup'&&q.confirmed){reply(state,{protocolVersion:2});return;}`);
  client.on('event', frame=>{
    if(frame.type==='extension_ui_request')client.send({type:'extension_ui_response',id:frame.id,confirmed:true});
  });
  const starting=client.start();
  await assert.rejects(client.call({type:'prompt',message:'too early'}), /not ready/i);
  await starting;
  assert.equal(client.isReady,true);
});

test('unregistered tool and URI requests receive private correlated refusals, not UI events or cancel replies', async t => {
  const client=await peer(t, `
    if(q.type==='get_state'){
      state={query:q,results:[]};
      write({type:'host_tool_call',id:'tool-x',toolCallId:'engine-call',toolName:'local-tool',arguments:{private:'do not publish'}});
      write({type:'host_uri_request',id:'uri-y',operation:'write',url:'private://example',content:'do not publish'});
      write({type:'host_tool_cancel',id:'cancel-tool',targetId:'tool-x'});
      write({type:'host_uri_cancel',id:'cancel-uri',targetId:'uri-y'});
    } else if(q.type==='get_commands')reply(q,state.results);
    else {state.results.push(q);if(state.results.length===2)reply(state.query,'refused both');}
  `);
  const seen=[];client.on('event',event=>seen.push(event.type));
  await client.start();
  assert.equal(await client.call({type:'get_state'},500),'refused both');
  const replies=await client.call({type:'get_commands'});
  const tool=replies.find(r=>r.type==='host_tool_result');
  assert.equal(tool.id,'tool-x');assert.equal(tool.isError,true);
  assert.equal(tool.result.content[0].type,'text');assert.match(tool.result.content[0].text,/not registered/i);
  const uri=replies.find(r=>r.type==='host_uri_result');
  assert.equal(uri.id,'uri-y');assert.equal(uri.isError,true);assert.match(uri.error,/not registered/i);
  assert.equal(replies.length,2);
  assert.ok(!seen.some(type=>type.startsWith('host_')));
});

test('paged history reports native refusal without replaying or mixing snapshots', async t => {
  const client=await peer(t, `if(q.type==='get_messages_page'&&q.limit===2&&!q.cursor){reply(q,{messages:['a','b'],totalMessages:4,nextCursor:'opaque'});return;}
    if(q.type==='get_messages_page'&&q.cursor==='opaque'){write({type:'response',id:q.id,command:q.type,success:false,code:'stale_cursor',error:'snapshot changed'});return;}
    reply(q,{messages:['a','from different snapshot']});`);
  await client.start();
  const first=await client.getMessagesPage(undefined,2);
  assert.deepEqual(first.messages,['a','b']);
  await assert.rejects(client.getMessagesPage(first.nextCursor,2),{code:'stale_cursor'});
});

test('same-command responses resolve by opaque ID, not arrival order; late/adversarial IDs never steal later calls', async t => {
  const client = await peer(t, `
    if(q.tag==='A'||q.tag==='late')state=q;
    if(q.tag==='B'){reply(q,'B');reply(state,'A');}
    if(q.tag==='C'){
      write({type:'response',command:q.type,id:state.id,success:false,error:'expired'});
      write({type:'response',command:q.type,id:42,success:false,error:'wrong ID type'});
      write({type:'response',command:'wrong-command',id:q.id,success:false,error:'wrong command'});
      reply(q,'C');}
    if(q.tag==='fail')write({type:'response',command:q.type,id:q.id,success:false,error:'snapshot changed',code:'stale_cursor'});`);
  await client.start();
  const ask = (tag, timeout) => client.call({type:'get_state',tag},timeout);
  assert.deepEqual(await Promise.all([ask('A'),ask('B')]), ['A','B']);
  await assert.rejects(ask('late', 30), /timed out/i);
  assert.equal(await ask('C'), 'C');
  await assert.rejects(ask('fail'), {code:'stale_cursor',message:'snapshot changed'});
});

test('disposal closes stdin, still delivers the final reply and event, and rejects outstanding calls on close', async t => {
  const client = await peer(t, `if(q.type==='get_state')rl.once('close',()=>reply(q,'on EOF'));`);
  await client.start();
  const events=[]; client.on('event', e=>events.push(e));
  const final = client.call({type:'get_state'});
  const missing = assert.rejects(client.call({type:'get_commands'}), /closed|exited/i);
  const exit = new Promise(resolve=>client.once('exit',resolve));
  await client.dispose();
  assert.equal(await final, 'on EOF'); assert.equal(await exit, 0); await missing;
  assert.equal(events.at(-1).text, 'drained after EOF');
});

test('clean stdout EOF delivers the final frame, rejects outstanding calls and prevents unobservable mutations', async t => {
  const client=await peer(t, `if(q.type==='get_state'){reply(q,'last frame');process.stdout.end();}`);
  await client.start();
  const unanswered=assert.rejects(client.call({type:'get_commands'},250),/stdout.*closed|EOF/i);
  assert.equal(await client.getState(),'last frame');
  await unanswered;
  assert.equal(client.isReady,false);
  assert.throws(()=>client.send({type:'prompt',message:'must not execute'}), /stdout.*closed|EOF|not ready/i);
});

test('dispose releases inherited stdout and stderr handles at the hard deadline, even after direct child exit', async t => {
  const client=await peer(t, `if(q.type==='hold_pipes'){const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:['ignore',1,2]});child.unref();reply(q,child.pid);}`);
  await client.start();
  const pid=await client.call({type:'hold_pipes'});
  const unanswered=assert.rejects(client.call({type:'get_state'}), /deadline/i);
  const exit=new Promise(resolve=>client.once('exit',resolve));
  let timeout;
  try {
    // The direct peer exits normally at stdin EOF; its own exit does not close inherited pipes.
    await Promise.race([client.dispose(150),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('dispose hung on inherited pipes')),2200);})]);
    await unanswered;
    assert.equal(await exit,0);
    assert.equal(client.isRunning,false);
  } finally {clearTimeout(timeout);try{process.kill(pid,'SIGTERM');}catch(err){if(err.code!=='ESRCH')throw err;}}
});

test('native frame loss is explicit and sticky; a later settlement cannot mask an incomplete transcript', async t => {
  const client=await peer(t, `write({type:'rpc_frame_error',originalType:'message_end',error:'RPC frame exceeded the transport limit'});write({type:'session_settled'});`);
  await client.start();
  const events=[];client.on('event',e=>events.push(e.type));
  const errors=[];client.on('error',e=>errors.push(e));
  const exit=new Promise(resolve=>client.once('exit',(_code,cause)=>resolve(cause)));
  await assert.rejects(client.call({type:'get_state'},250), /message_end.*transcript incomplete/i);
  assert.match((await exit).message,/message_end.*transcript incomplete/i);
  assert.match(errors[0].message,/transport limit/);
  assert.ok(!events.includes('session_settled'));
});

test('pipe congestion preserves order, and does not replay a timed-out queued mutation', async t => {
  const client = await peer(t, `if(q.type==='gate') {process.stdin.pause();write({type:'paused'});setTimeout(()=>process.stdin.resume(),120);}
    if(q.type==='fragment')state=(state||'')+q.tag;
    if(q.type==='get_state')reply(q,state);`);
  await client.start();
  const paused=once(client,'event'); client.send({type:'gate'}); await paused;
  const data='x'.repeat(512*1024);
  for(const tag of ['A','B','C','D'])client.send({type:'fragment',tag,data});
  await assert.rejects(client.call({type:'fragment',tag:'late'},10), /timed out/i);
  assert.equal(await client.call({type:'get_state'}),'ABCD');
});

const chunks = `const prefix=Buffer.from(JSON.stringify({type:'response',command:q.type,id:q.id,success:true,data:''}).slice(0,-2));
  const size=256*1024;
  const bytes=Buffer.concat([prefix,Buffer.alloc(size-prefix.length-1,120),Buffer.from('🌱'),Buffer.alloc(3*size,121),Buffer.from('\"}')]);
  const make=(i)=>({type:'rpc_chunk',chunkId:'wire-1',index:i,count:Math.ceil(bytes.length/size),byteLength:bytes.length,data:bytes.subarray(i*size,(i+1)*size).toString('base64')});`;
test('decodes a chunked reply with a multibyte character crossing a chunk boundary', async t => {
  const client=await peer(t, `${chunks} for(let i=0;i<Math.ceil(bytes.length/size);i++)write(make(i));`);
  await client.start();
  const text = await client.call({type:'get_state'});
  assert.match(text,/^x+🌱y+$/u); assert.equal(text.slice(-3*256*1024), 'y'.repeat(3*256*1024));
});

for(const [name,emit,reason,ad] of [
  ['interrupted chunks', `write(make(0));write({type:'notice',text:'not deliverable'});`, /interrupted/i],
  ['reordered chunks', `write(make(0));write(make(2));`, /sequence|index/i],
  ['changed chunk ID', `write(make(0));write({...make(1),chunkId:'other'});`, /sequence|id/i],
  ['unsupported chunk count', `write({...make(0),count:257});`, /metadata|count/i],
  ['excess declared bytes', `write(make(0));`, /limit|metadata|length/i, {maxReassembledFrameBytes:1048576}],
  ['unmet declared bytes', `for(let i=0;i<Math.ceil(bytes.length/size);i++)write({...make(i),byteLength:bytes.length+1});`, /length/i],
  ['invalid base64', `write({...make(0),data:'aa!!'});`, /base64|chunk data/i],
  ['invalid UTF-8', `bytes[size]=255;for(let i=0;i<Math.ceil(bytes.length/size);i++)write(make(i));`, /utf|encoded data/i],
  ['unfinished chunks at EOF', `write(make(0));process.stdout.end();`, /incomplete|unfinished/i],
  ['oversized unterminated physical frame', `process.stdout.write(' '.repeat(512));`, /physical|limit/i,{maxFrameBytes:512}],
]) test(`fails closed on ${name} without publishing partial events`, async t => {
  const client=await peer(t, `${chunks}${emit}`, {ready:ad});
  await client.start();
  const delivered=[];client.on('event', e=>delivered.push(e));
  await assert.rejects(client.call({type:'get_state'},1000),reason);
  assert.deepEqual(delivered.filter(e=>e.type==='rpc_chunk'||e.text==='not deliverable'), []);
});

// Opt-in checksum-pinned Linux x64 release. The test child (and therefore OMP) gets no inherited credentials/profile.
const binary=process.env.OMP_RPC_SMOKE_BINARY;
test('audited official binaries negotiate, return native state, and exit 0 on EOF', {skip:!binary}, async () => {
  const hash=createHash('sha256'); for await(const bytes of createReadStream(binary))hash.update(bytes);
  const digest=hash.digest('hex'), current=digest==='b1e7f6ef160ff8db2795ea34086a4f147909baa7dc57752845edd3a5276b8631';
  assert.ok(current || digest==='74587bb885e02a175dd1b1764673ec3b7b4ae3eaefd157fdfb1caed672d57276','Expected a checksum-verified Linux x64 OMP 19.4.7 or 19.4.8 release');
  const cwd=await mkdtemp(join(tmp,'real-')); const home=join(cwd,'home'), agent=join(cwd,'agent');
  await Promise.all([mkdir(home),mkdir(agent)]);
  const id=randomUUID();
  // Credential-free OMP requires a selectable model even for get_state. This is a
  // keyless loopback declaration, not a running server; this test submits no prompt.
  await writeFile(join(agent, 'models.yml'), `providers:
  smoke:
    api: openai-completions
    auth: none
    baseUrl: http://127.0.0.1:1/v1
    models:
      - id: offline
`);
  const script=`import {OmpRpcClient} from ${JSON.stringify(pathToFileURL(bundle).href)};
    const client=new OmpRpcClient(${JSON.stringify({ompPath:binary,cwd,freshSessionId:id,workspaceTrusted:true,model:'smoke/offline',extraArgs:['--system-prompt','--continue']})});
    client.on('stderr', line=>console.error(line));
    const exit=new Promise(resolve=>client.once('exit',resolve));
    try {await client.start(); const state=await client.getState();await client.dispose();
      console.log(JSON.stringify([state.sessionId,client.readyInfo?.supportedProtocolVersions,client.deltaProjection,state.continueShortcuts??null,await exit]));
    }finally{await client.dispose();}`;
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script],{
    cwd,timeout:45000,env:{HOME:home, PI_CODING_AGENT_DIR:agent, OMP_DAEMON_IDLE_EXIT_GRACE_MS:'100', PATH:'/usr/bin:/bin', LANG:'C.UTF-8', CI:'1'}
  });
  assert.deepEqual(JSON.parse(stdout), [id,[1,2],true,current?['.','c']:null,0]);
});
