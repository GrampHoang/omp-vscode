import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

const req = createRequire(import.meta.url);
const source = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const loadController = new Function('module', 'require', transformSync(source('../src/omp/voice.ts'), {
  loader:'ts',format:'cjs',target:'node18',
}).code);
const voiceScript = new vm.Script(source('../media/omp-voice.js'));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(rpc) {
  const mod = {}, wire = [], posts = [], warnings = [], drafts = new Map([['origin','before'],['other','untouched']]);
  let tab = 'origin', pick, consent = true;
  const ui = { window: {
    async showQuickPick(items) { return typeof pick === 'function' ? pick(items) : items.find(item => item.id === pick); },
    async showWarningMessage(_msg, _opts, yes) { return consent ? yes : undefined; },
  }, workspace: { isTrusted: true } };
  loadController(mod, name => name === 'vscode' ? ui : req(name));
  const session = { generation:4, async call(command, timeout) { wire.push(command); return rpc(command, timeout); } };
  let deliver;
  const ctl = new mod.exports.VoiceController({ tabId:'origin', session, visible:() => tab === 'origin', post:m => { posts.push(m); deliver?.(m); },
    insertDraft:(id,generation,text) => { assert.equal(generation,4); drafts.set(id,`${drafts.get(id)} ${text}`); }, notify:m => warnings.push(m) });
  return { ctl, wire, posts, warnings, drafts, session, menu(id) { pick=id; return ctl.open(); }, tab(id) {tab=id;}, consent(v) {consent=v;}, deliver(fn) {deliver=fn;} };
}

test('stop overtakes start; terminal frame updates only the originating draft once', async () => {
  const start=deferred(), stop=deferred();
  const h=fixture(cmd => cmd.type === 'dictation_start' ? start.promise : stop.promise);
  const starting=h.menu('dictation'); await tick();
  const {captureId} = h.wire[0];
  const frame = (type, extra) => h.ctl.handleEvent({type,captureId,...extra});
  frame('dictation_transcript',{text:'old'}); frame('dictation_transcript',{text:'replacement'});
  assert.equal(h.posts.at(-1).transcript,'replacement');
  const stopping=h.menu('stop'); await tick(); h.tab('other');
  frame('dictation_end',{captureId:'stale',text:'wrong'});
  frame('dictation_end',{text:'dictated text'}); frame('dictation_end',{text:'duplicate'});
  stop.resolve({text:'dictated text'}); start.reject(Error('cancelled')); await Promise.all([starting,stopping]);
  assert.deepEqual([...h.drafts], [['origin','before dictated text'],['other','untouched']]);
  assert.deepEqual(h.wire.map(x=>x.type), ['dictation_start','dictation_stop']);
});

test('refused permission sends nothing; native rejection is reported without stopping another owner', async () => {
  const h=fixture(() => { throw Error('Speech-to-text is disabled. Enable it in settings: stt.enabled'); });
  h.consent(false); await h.menu('dictation'); assert.deepEqual(h.wire,[]);
  h.consent(true); await h.menu('dictation'); assert.match(h.warnings.at(-1), /stt.enabled/);
  assert.deepEqual(h.wire.map(x=>x.type), ['dictation_start']);
});

test('request timeouts stop the microphone and a late flush is still inserted', async () => {
  const h=fixture((cmd,deadline) => { assert.equal(deadline,600000); throw Error(`Timed out waiting for ${cmd.type} response`); });
  await h.menu('dictation'); const {captureId} = h.wire[0];
  assert.deepEqual(h.wire.map(x=>x.type), ['dictation_start','dictation_stop']);
  h.ctl.handleEvent({type:'dictation_end',captureId,text:'late flush'});
  assert.equal(h.drafts.get('origin'),'before late flush'); assert.ok(h.warnings.some(w=>/Timed out/.test(w)));
});

// WebRTC and microphone are the only media resources replaced. Drive the actual host,
// browser bridge, consent gate and signaling in both directions without capturing audio.
function browser(h, media) {
  const peers=[], tracks=[], channels=[], listeners=new Map();
  function element() { return {textContent:'', hidden:false, setAttribute(){}, replaceChildren(){}, append(){}, remove(){}, pause(){}, async play(){}}; }
  const track={kind:'audio',enabled:true,stop(){this.stopped=true;}}; tracks.push(track);
  const stream={getAudioTracks:()=>[track], getTracks:()=>[track]};
  const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\na=rtpmap:111 opus/48000/2\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  class Peer {
    constructor(){peers.push(this);}
    addTransceiver(t,opts){assert.equal(t,track); assert.equal(opts.direction,'sendrecv'); return {setCodecPreferences(){}};}
    createDataChannel(name){const ch={name,close(){this.closed=true;}}; channels.push(ch); return ch;}
    async createOffer(){return {type:'offer',sdp:offer};} async setLocalDescription(v){this.localDescription=v;}
    async setRemoteDescription(v){this.remoteDescription=v;}
    close(){this.closed=true; this.connectionState='closed'; this.onconnectionstatechange?.();}
  }
  const context={ document:{createElement:element,addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name),hidden:false}, navigator:{mediaDevices:{getUserMedia:async()=>media ? media.promise : stream}},
    RTCPeerConnection:Peer, RTCRtpSender:{getCapabilities:()=>({codecs:[{mimeType:'audio/opus'}]})}, setTimeout,clearTimeout,addEventListener(){},removeEventListener(){} };
  voiceScript.runInNewContext(context);
  const container=element(), bridge=context.ompVoice.mount({post:m=>void h.ctl.handleMessage(m),container});
  bridge.bind('origin',4); h.deliver(m=>bridge.receive(m)); return {bridge, peers, tracks, channels, stream, offer, container,
    hide() { context.document.hidden=true; listeners.get('visibilitychange')(); } };
}
for (const state of ['failed','closed','disconnected']) test(`WebRTC answers, mutes the sending track, and stops exactly once when ${state}`, async () => {
  const h=fixture(cmd => cmd.type==='live_connect' ? {voice:'sol',sdpAnswer:'answer'} : cmd.type==='live_mute' ? {muted:cmd.muted} : {});
  const b=browser(h);
  await h.ctl.handleMessage({type:'voicePeer', action:'offer',tabId:'origin',generation:4,captureId:'forged',sdpOffer:b.offer});
  assert.equal(h.wire.length,0);
  await h.menu('client'); await tick(); assert.equal(h.wire[0].sdpOffer,b.offer);
  const pc=b.peers[0]; assert.equal(pc.remoteDescription.sdp,'answer'); assert.equal(b.channels[0].name,'oai-events');
  await h.menu('mute'); assert.equal(b.tracks[0].enabled,false);
  h.ctl.handleEvent({type:'live_phase',phase:'listening'}); assert.equal(b.tracks[0].enabled,true);
  pc.connectionState=state; pc.onconnectionstatechange(); b.bridge.dispose(); h.ctl.disconnect(); await tick();
  assert.deepEqual(h.wire.map(x=>x.type),['live_connect','live_mute','live_stop']);
  assert.ok(b.tracks[0].stopped && pc.closed && b.channels[0].closed);
});

test('switching away while browser permission is pending releases any later track without creating a call', async () => {
  const h=fixture(()=>{throw Error('unexpected call');}), media=deferred(), b=browser(h,media);
  await h.menu('client'); b.bridge.bind('other',7); media.resolve(b.stream); await tick();
  assert.ok(b.tracks[0].stopped); assert.deepEqual(h.wire,[]); b.bridge.dispose();
});

test('host voice never requests client media; a stale generation cannot stop the new machine session', async () => {
  const h=fixture(()=>({voice:'sol'}));
  await h.menu('host'); assert.deepEqual(h.wire,[{type:'live_start'}]);
  assert.ok(!h.posts.some(m=>m.action==='prepare'));
  h.session.generation++;
  h.ctl.handleEvent({type:'live_transcript',role:'user',turn:0,text:'wrong',final:true});
  h.ctl.dispose();
  assert.ok(!h.posts.some(m=>m.transcript?.includes('wrong')));
  assert.deepEqual(h.wire,[{type:'live_start'}]);
});

test('client microphone refusal is visible and cannot fall back to the OMP microphone', async () => {
  const h=fixture(()=>{}), media=deferred(), b=browser(h,media);
  await h.menu('client'); media.reject(Error('Permission denied by policy')); await tick();
  assert.deepEqual(h.wire,[]); assert.match(h.warnings.at(-1),/Permission denied by policy/);
  b.bridge.dispose();
});

const binary=process.env.OMP_RPC_SMOKE_BINARY;
test('isolated OMP refuses disabled dictation before opening a microphone and the actual controller explains why', {skip:!binary}, async () => {
  const root=await mkdtemp(join(tmpdir(),'omp-disabled-stt-')), home=join(root,'home'), agent=join(root,'agent');
  let child, exited;
  try {
    await Promise.all([mkdir(home),mkdir(agent)]);
    await writeFile(join(agent,'config.yml'),'stt:\n  enabled: false\n');
    // Offline RPC requires a model identity even for commands which cannot invoke a model.
    await writeFile(join(agent,'models.yml'),'providers:\n  local-check:\n    auth: none\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    models:\n      - id: unused\n');
    child=spawn(binary,['--mode','rpc-ui','--cwd',root,'--model','local-check/unused','--offline','--no-extensions','--no-tools','--no-session'], {
      cwd:root, env:{HOME:home, PI_CODING_AGENT_DIR:agent, PATH:'/usr/bin:/bin', LANG:'C.UTF-8', CI:'1'},
      stdio:['pipe','pipe','pipe'], timeout:15000,
    });
    let diagnostic='';
    exited=once(child,'exit'); child.stderr.setEncoding('utf8');
    child.stderr.on('data',s=>{ diagnostic=(diagnostic+s).slice(-2048); });
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
    async function next(predicate) {
      for (;;) {
        const line=await lines.next();
        if (line.done) throw Error(`OMP closed before the expected frame: ${diagnostic}`);
        const frame=JSON.parse(line.value);
        if (predicate(frame)) return frame;
        if (frame.type.startsWith('dictation_')) throw Error(`Unexpected capture in disabled profile: ${frame.type}`);
      }
    }
    await next(f=>f.type==='ready');
    const h=fixture(async cmd=>{
      child.stdin.write(JSON.stringify({...cmd,id:'disabled'})+'\n');
      const frame=await next(f=>f.type==='response' && f.id==='disabled');
      if (!frame.success) throw Error(frame.error);
      return frame.data;
    });
    await h.menu('dictation');
    assert.match(h.warnings.at(-1),/Speech-to-text is disabled.*stt.enabled/);
    child.stdin.end(); assert.equal((await exited)[0],0);
  } finally {
    if (child && child.exitCode===null && child.signalCode===null) { child.kill(); await exited; }
    await rm(root,{recursive:true,force:true});
  }
});

test('a cancelled start response after a stop deadline cannot discard the late terminal transcript', async () => {
  const start=deferred();
  const h=fixture(cmd=>{
    if (cmd.type==='dictation_start') return start.promise;
    throw Error('Timed out waiting for dictation_stop response');
  });
  const starting=h.menu('dictation'); await tick();
  await h.menu('stop'); start.reject(Error('Start cancelled')); await starting;
  h.ctl.handleEvent({type:'dictation_end',captureId:h.wire[0].captureId,text:'flushed after timeout'});
  assert.equal(h.drafts.get('origin'),'before flushed after timeout');
});

test('an ordinary backend timeout refusal cannot stop another live session', async () => {
  const h=fixture(()=>{throw Error('Provider timed out acquiring the device');});
  await h.menu('host'); assert.deepEqual(h.wire,[{type:'live_start'}]);
  assert.match(h.warnings.at(-1),/Provider timed out/);
});

test('audio consent does not authorize a webview video offer', async () => {
  const h=fixture(()=>({voice:'sol',sdpAnswer:'answer'}));
  await h.menu('client');
  const {tabId,generation,captureId}=h.posts.at(-1);
  await h.ctl.handleMessage({type:'voicePeer',action:'offer',tabId,generation,captureId,
    sdpOffer:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\na=rtpmap:111 opus/48000/2\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'});
  assert.deepEqual(h.wire,[]); assert.ok(h.warnings.some(x=>/offer/.test(x)));
});

test('a hidden view does not retain a recording indicator when the final frame arrived offscreen', async () => {
  const h=fixture(()=>{}), b=browser(h);
  await h.menu('dictation'); assert.equal(b.container.hidden,false);
  h.tab('other'); h.deliver(undefined); b.hide();
  h.ctl.handleEvent({type:'dictation_end',captureId:h.wire[0].captureId,text:'finished'});
  h.tab('origin'); h.deliver(m=>b.bridge.receive(m)); b.bridge.bind('origin',4); h.ctl.reveal();
  assert.equal(b.container.hidden,true); b.bridge.dispose();
});

test('a Mute choice shown before the first acknowledgement cannot unmute the track', async () => {
  const ack=deferred(), selection=deferred();
  let first=true;
  const h=fixture(cmd=>{
    if (cmd.type==='live_connect') return {voice:'sol',sdpAnswer:'answer'};
    if (cmd.type==='live_mute' && first) { first=false; return ack.promise; }
    return {muted:cmd.muted};
  });
  const b=browser(h);
  try {
    await h.menu('client'); await tick();
    const initial=h.menu('mute'); await tick();
    const second=h.menu(async items=>{
      const mute=items.find(item=>item.label==='Mute microphone');
      assert.ok(mute); await selection.promise; return mute;
    });
    ack.resolve({muted:true}); await initial;
    selection.resolve(); await second;
    assert.equal(b.tracks[0].enabled,false);
    assert.ok(h.wire.every(cmd=>cmd.type!=='live_mute' || cmd.muted===true));
  } finally { b.bridge.dispose(); }
});

for (const phase of ['error','unexpected_phase']) test(`a ${phase} phase cannot reactivate a muted microphone`, async () => {
  const h=fixture(cmd=>cmd.type==='live_connect' ? {voice:'sol',sdpAnswer:'answer'} : {muted:cmd.muted});
  const b=browser(h);
  try {
    await h.menu('client'); await tick(); await h.menu('mute');
    h.ctl.handleEvent({type:'live_phase',phase}); assert.equal(b.tracks[0].enabled,false);
    h.ctl.handleEvent({type:'live_end',error:'voice connection failed'}); assert.ok(b.tracks[0].stopped);
  } finally { b.bridge.dispose(); }
});
