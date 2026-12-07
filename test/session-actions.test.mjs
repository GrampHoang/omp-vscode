import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
const load=createRequire(import.meta.url);
const {outputFiles} = await build({entryPoints:['src/chat/sessionActions.ts'],bundle:true,platform:'node',format:'cjs',external:['vscode'],write:false});
function fixture(window, dispatch, workspace) {
  const module={exports:{}}, calls=[],listeners=new Set();
  vm.runInNewContext(outputFiles[0].text,{module,exports:module.exports,require:id=>id==='vscode'?{window,workspace,QuickPickItemKind:{Separator:-1}}:load(id),setTimeout,clearTimeout,queueMicrotask,Date});
  const session={generation:1,getSessionId:()=> 's',getCommands:()=>[],refreshSessionState:async()=>{},onDidChange:()=>({dispose(){}}),onWireEvent(listener){listeners.add(listener);return{dispose(){listeners.delete(listener)}}},async call(c){calls.push(JSON.parse(JSON.stringify(c)));return dispatch(c)}};
  return {session,calls,fire:event=>{for(const l of listeners) l(event)},...module.exports};
}
function picker(select) {
  let accept,hide;
  return {items:[],selectedItems:[],onDidAccept(fn){accept=fn;return {dispose(){}}},onDidHide(fn){hide=fn;return {dispose(){}}},show(){setImmediate(async()=>{const item=await select(this);if(!item) return hide();this.selectedItems=[item];accept()})},hide(){hide?.()},dispose(){}};
}

test('model picker preserves exact provider/id and never applies a stale generation selection',async()=>{
  for(const stale of [false,true]) {
    const f=fixture({async showQuickPick(items){if(stale)f.session.generation++;return items.find(i=>i.detail?.includes('nested/model'))}}, c=> c.type==='get_model_picker'?{recent:1,total:2,rows:[{provider:'one',id:'model',name:'Same'},{provider:'two',id:'nested/model',name:'Same'}]}:undefined);
    const work=f.runSessionAction(f.session,'model');
    if(stale) await assert.rejects(work,/previous OMP session/); else await work;
    assert.deepEqual(f.calls.filter(c=>c.type==='set_model'),stale?[]:[{type:'set_model',provider:'two',modelId:'nested/model'}]);
  }
});

test('unranked discovery never fabricates a model when no available provider is configured',async()=>{
  const f=fixture({showInformationMessage:async()=>{}},cmd=>{if(cmd.type==='get_available_models')return {models:[]};throw Error('unexpected action')});
  await f.runSessionAction(f.session,'available-models');
  assert.deepEqual(f.calls,[{type:'get_available_models'}]);
});

test('declining a Quick Role never changes state; an accepted role preserves its explicit effort',async()=>{
  for(const accept of [false,true]) {
    const f=fixture({showQuickPick:async items=>!f.calls.some(c=>c.query==='@')?items.find(i=>i.label==='Browse quick roles'):accept?items.find(i=>i.label.includes('@smol')):undefined},cmd=>cmd.type==='get_model_picker'?{recent:0,total:1,rows:cmd.query==='@'?[{name:'Local',id:'nest/id',provider:'fixture',role:'smol',thinkingLevel:'low'}]:[]}:undefined);
    await f.runSessionAction(f.session,'model');
    assert.deepEqual(f.calls.filter(c=>c.type==='set_model'),accept?[{type:'set_model',provider:'fixture',modelId:'nest/id',role:'smol',thinkingLevel:'low'}]:[]);
  }
});

test('restore queue returns both lanes and images to the originating draft; stale acknowledgement is discarded',async()=>{
  const image={type:'image',mimeType:'image/png',data:'AA=='};
  for(const stale of [false,true]){
    const f=fixture({showWarningMessage:async(_m,_opts,yes)=>yes},()=>{if(stale)f.session.generation++;return {steering:[{text:'a',images:[image]}],followUp:[{text:'b'}]};});
    const drafts=[];
    const work=f.runSessionAction(f.session,'abort-and-restore-queue','',async(text,images)=>drafts.push([text,Array.from(images)]));
    if(stale)await assert.rejects(work,/previous OMP session/);else await work;
    assert.deepEqual(drafts,stale?[]:[['a\n\nb',[image]]]);
  }
});

test('goal rejection is surfaced without replacing or resuming the active goal',async()=>{
  const f=fixture({showQuickPick:async items=>items.find(i=>(i.label||i).includes('Pause'))}, c=>{if(c.op==='get')return {goal:{id:'g',status:'active',objective:'Ship',tokensUsed:34,tokenBudget:90,timeUsedSeconds:3}};throw Error('session busy')});
  await assert.rejects(f.runSessionAction(f.session,'goal'),/session busy/);
  assert.deepEqual(f.calls.filter(c=>c.op!=='get'),[{type:'goal',op:'pause'}]);
});

const budgetGoal={id:'first',status:'budget-limited',objective:'ship a release',tokensUsed:100,tokenBudget:100,timeUsedSeconds:2};
test('a budget-limited goal offers Pause, not Create, and can be paused without spending more',async()=>{
  let options;
  const f=fixture({showQuickPick:async items=>{options=items.map(i=>i.op);return items.find(i=>i.op==='pause')},showInformationMessage:async()=>{}},
    c=>({goal:c.op==='pause'?{...budgetGoal,status:'paused'}:budgetGoal}));
  await f.runSessionAction(f.session,'goal');
  assert.ok(!options.includes('create'));assert.ok(f.calls.some(c=>c.op==='pause'));
});

test('the goal named in drop confirmation must still exist before any mutation',async()=>{
  let confirmed,live=budgetGoal;
  const f=fixture({showQuickPick:async items=>items.find(i=>i.op==='drop'),showWarningMessage:async(msg,opts,yes)=>{
    confirmed=msg;live={...budgetGoal,id:'replacement',objective:'another release'};return yes;
  }},()=>({goal:live}));
  await assert.rejects(f.runSessionAction(f.session,'goal'),/goal changed/i);
  assert.ok(confirmed.includes(budgetGoal.objective));
  assert.deepEqual(f.calls.filter(c=>c.op!=='get'),[]);
});

test('roster/detail controls address the ID rather than the displayed name; subscriptions stop on close',async()=>{
  for(const verb of ['Steer','Cancel']) {
    const f=fixture({createQuickPick:()=>picker(p=>p.items.find(i=>i.detail?.includes('child-2')&&i.label.includes('worker'))??p.items.find(i=>i.label.startsWith(verb))),showInputBox:async()=> 'adjust scope',showWarningMessage:async(_m,_opts,yes)=>yes,showInformationMessage:async()=>{}}, c=>{
      if(c.type==='get_subagents') return {subagents:['child-1','child-2'].map((id,index)=>({id,index,agent:'worker',status:'running',lastUpdate:0,sessionFile:'fixture/'+id}))};
      if(c.type==='get_subagent_messages') return {messages:[],nextByte:0,reset:false};
      if(c.type==='cancel_subagent')return {cancelled:true};
    });
    await f.runSessionAction(f.session,'subagents');
    assert.deepEqual(f.calls.find(c=>c.type===(verb==='Steer'?'steer_subagent':'cancel_subagent')),verb==='Steer'?{type:'steer_subagent',subagentId:'child-2',message:'adjust scope'}:{type:'cancel_subagent',subagentId:'child-2'});
    assert.deepEqual(f.calls.filter(c=>c.type==='set_subagent_subscription').map(c=>c.level),['progress','events','off']);
  }
});

test('BTW concurrent streams update their own topics and closing a record never injects it',async()=>{
  const observed=[];
  const f=fixture({createQuickPick:()=>picker(async p=>{
    const redraw=new Promise(resolve=>Object.defineProperty(p,'items',{set:items=>resolve(items)}));
    f.fire({type:'btw_delta',recordId:'b',delta:'blue'});f.fire({type:'btw_delta',recordId:'a',delta:'amber'});
    observed.push(...(await redraw).map(i=>[i.label,i.detail]));
  })}, c=>{if(c.type==='get_btw_history')return {records:['a','b'].map(id=>({id,question:'topic '+id,answer:'',status:'running',followUps:[]}))}});
  await f.runSessionAction(f.session,'btw');
  assert.ok(observed.some(([q,a])=>q.includes('topic a') && a?.includes('amber') && !a.includes('blue')));
  assert.ok(observed.some(([q,a])=>q.includes('topic b') && a?.includes('blue') && !a.includes('amber')));
  assert.deepEqual(f.calls.map(c=>c.type),['get_btw_history']);
});

test('command notices are bounded; full public report is available only in its own session; share output is never retained',async()=>{
  const opened=[],picks=[];
  const f=fixture({showQuickPick:async items=>{picks.push(...items.map(i=>i.label));return items[0]},showTextDocument:async doc=>opened.push(doc),showInformationMessage:async()=>{}},()=>{}, {openTextDocument:async({content})=>content});
  const publicText='Fixture detail\n'+'abc'.repeat(4000)+'\nlast line';
  const n=f.sessionNotice({type:'command_output',text:publicText},f.session);
  assert.ok(n.text.length<3000);assert.match(n.text,/Fixture detail/);assert.doesNotMatch(n.text,/last line/);
  assert.equal(f.sessionNotice({type:'command_output',text:'Share URL: https://example.invalid/secret'},f.session),undefined);
  await f.runSessionAction(f.session,'command-reports');
  assert.ok(opened[0].includes(publicText));assert.ok(!picks.join(' ').includes('secret'));
  f.session.generation++;
  await f.runSessionAction(f.session,'command-reports');
  assert.equal(opened.length,1);
});

test('native queue cannot withdraw delivered steering or target a later duplicate; recall restores only an acknowledged chip',async()=>{
  const queue={steering:['already delivered'],followUp:['repeat','repeat','refused','draft'],liveSteered:1};
  for(const [target,ordinal,expected] of [['already delivered',0,[]],['repeat',1,[]],['refused',0,[]],['draft',0,['draft']]]){
    const drafts=[],edits=[];
    const f=fixture({createQuickPick:()=>picker(p=>p.items.filter(i=>i.label===target)[ordinal]),showInformationMessage:async()=>{},showQuickPick:async items=>items.find(i=>(i.label??i).includes('Recall'))},()=>{throw Error('not a raw webview call')});
    f.session.getQueue=()=>queue;
    f.session.removeQueued=async(lane,index,message)=>{edits.push([lane,index,message]);return {removed:message==='draft'}};
    await f.runSessionAction(f.session,'queue','',text=>drafts.push(text));
    assert.deepEqual(drafts,expected);
    assert.deepEqual(edits,['already delivered','repeat'].includes(target)?[]:[['followUp',target==='draft'?3:2,target]]);
  }
});

test('a child message completion reads only the next transcript bytes for the selected child',async()=>{
  let opened='';
  const f=fixture({createQuickPick:()=>picker(async p=>{
    if(p.title==='Running OMP subagents')return p.items[0];
    const updated=new Promise(resolve=>Object.defineProperty(p,'items',{set:items=>resolve(items)}));
    f.fire({type:'subagent_event',payload:{id:'unselected',event:{type:'message_end'}}});
    f.fire({type:'subagent_event',payload:{id:'chosen',event:{type:'message_end'}}});
    return (await updated).find(i=>i.label==='Read transcript');
  }),showTextDocument:async text=>{opened=text}},c=>{
    if(c.type==='get_subagents')return {subagents:[{id:'chosen',status:'running',agent:'Worker',sessionFile:'fixture.jsonl'}]};
    if(c.type==='get_subagent_messages')return {reset:c.fromByte===90,nextByte:c.fromByte===0?90:11,messages:[{role:'assistant',content:c.fromByte===0?'old tail':'replacement after rotation'}]};
  },{openTextDocument:async({content})=>content});
  await f.runSessionAction(f.session,'subagents');
  assert.deepEqual(f.calls.filter(c=>c.type==='get_subagent_messages').map(c=>[c.subagentId,c.fromByte]),[['chosen',0],['chosen',90]]);
  assert.match(opened,/replacement after rotation/);assert.doesNotMatch(opened,/old tail/);
});

test('an upstream steering suggestion is presented for review; only the reviewed edit reaches the main session',async()=>{
  const turn={id:'topic',question:'why',answer:'partial',status:'running',updatedAt:1};
  let offered;
  const f=fixture({createQuickPick:()=>picker(async p=>{
    if(p.title==='OMP side questions')return p.items.find(i=>i.label==='why');
    const redraw=new Promise(resolve=>Object.defineProperty(p,'items',{set:items=>resolve(items)}));
    f.fire({type:'btw_record',record:{...turn,answer:'A detailed report',status:'complete',updatedAt:2},inject:'Server steering text'});
    return (await redraw).find(i=>i.label.startsWith('Send to main session'));
  }),showInputBox:async opts=>{offered=opts.value;return 'Reviewed edit'}},c=>c.type==='get_btw_history'?{records:[turn]}:undefined);
  await f.runSessionAction(f.session,'btw');
  assert.equal(offered,'Server steering text');
  assert.deepEqual(f.calls.filter(c=>c.type==='steer'||c.type==='prompt'),[{type:'steer',message:'Reviewed edit'}]);
});

test('renaming a phase preserves all tasks and notes; edits refuse to replace a concurrently changed todo list',async()=>{
  const task={content:'Review',status:'pending',details:'Check pagination',notes:['Keep cursor']};
  for(const stale of [false,true]){
    let reads=0;
    const f=fixture({showQuickPick:async items=>items.find(i=>i?.label==='Manage phase…')??items.find(i=>i==='Rename phase…'),showInputBox:async()=> 'QA'},c=>{
      if(c.type==='get_state')return {todoPhases:[{name:'Check',tasks:[(reads++&&stale)?{...task,status:'completed'}:{...task}]}]};
    });
    const run=f.runSessionAction(f.session,'todos');
    if(stale)await assert.rejects(run,/todos changed/);else await run;
    assert.deepEqual(f.calls.filter(c=>c.type==='set_todos'),stale?[]:[{type:'set_todos',phases:[{name:'QA',tasks:[task]}]}]);
  }
});
