import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import type { SessionManager } from '../omp/sessionManager';
import type { OmpRpcEvent, QueueState } from '../omp/types';
import { pickModel } from '../omp/modelCatalog';
import { resolveSlashCommand } from '../omp/commandCatalog';

type Command = {type:string; [key:string]:unknown};
type Image = {type:'image';data:string;mimeType:string};
type RestoreDraft = (text:string,images:readonly Image[])=>void|Promise<void>;
class Origin {
  private readonly generation:number;
  private readonly id:string|undefined;
  constructor(readonly session:SessionManager) {
    this.generation=session.generation;
    this.id=session.getSessionId();
  }
  get current() {return this.generation===this.session.generation && this.id===this.session.getSessionId();}
  check() {if (!this.current) throw new Error('This picker belongs to a previous OMP session. Open it again.');}
  readonly call = async <T>(cmd:Command,timeoutMs?:number):Promise<T> => {
    this.check();
    const result=await this.session.call<T>(cmd,timeoutMs);
    this.check();
    return result;
  };
}

const actionLabels = {
  model:'Choose session model', thinking:'Choose thinking level', 'cycle-model':'Cycle model', 'cycle-thinking':'Cycle thinking',
  'available-models':'Choose from unranked available models',
  fast:'Fast mode', slow:'Slow mode', compact:'Compact context', 'auto-compaction':'Automatic compaction', retry:'Automatic retry',
  'abort-retry':'Abort pending retry', warming:'Cache warming', steering:'Steering queue delivery', 'follow-up':'Follow-up queue delivery', interrupt:'Tool interruption mode',
  'abort-and-prompt':'Interrupt and send a new prompt', 'abort-and-restore-queue':'Interrupt and restore queue to draft',
  'abort-and-deliver-queue':'Interrupt and deliver queue', 'resume-turn':'Resume interrupted turn','abort-bash':'Abort foreground bash',
  goal:'Goal and token budget','guided-goal':'Guided goal interview (TUI / SDK)',todos:'Phased todos', subagents:'Live subagents',
  btw:'Side questions (BTW)', advisor:'Advisor', 'session-stats':'Current session statistics',
  queue:'Queued messages and steering', 'command-reports':'Read command output',
};
type Goal = {id:string;objective:string;status:string;tokensUsed:number;tokenBudget?:number;timeUsedSeconds:number};
type Todo = {content:string;status:string;details?:string;notes?:string[]};
type Phase = {name:string;tasks:Todo[]};
type State = {model?:{name:string;id:string;provider:string}; configuredThinkingLevel?:string;thinkingLevel?:string;thinkingLevels?:string[];fastModeEnabled:boolean;fastModeActive:boolean;slowModeEnabled:boolean;slowModeSupported:boolean;slowModeScope?:string;autoCompactionEnabled:boolean;steeringMode:string;followUpMode:string;interruptMode:string;todoPhases:Phase[];usageLimit?:{stage:string;allowanceLeftPercent?:number;resetsAtSec?:number;extraUsage?:boolean}};
const MAX_LINE=512;
function excerpt(value:unknown,max=MAX_LINE):string {
  if(typeof value!=='string')return '';
  return value.length>max ? value.slice(0,max-1)+'…' : value;
}
function describeMessage(message:unknown,max=8192):string {
  const m=message as {role?:string;content?:string|{type:string;text?:string;name?:string}[]};
  if(!m)return '';
  const parts=[`${m.role??'message'}: `];let left=max-parts[0].length;
  if(Array.isArray(m.content)) for(const block of m.content){
    const text=excerpt(block.type==='text'?block.text:block.type==='toolCall'?`[${block.name}]`:`[${block.type}]`,left);
    parts.push(text);left-=text.length;if(left<2)break;
  } else parts.push(excerpt(m.content,left));
  return parts.join('');
}
async function showText(title:string,text:string) {
  const doc=await vscode.workspace.openTextDocument({language:'plaintext',content:`${title}\n\n${text}`});
  await vscode.window.showTextDocument(doc,{preview:true});
}
async function confirm(label:string,detail:string) {
  return await vscode.window.showWarningMessage(detail,{modal:true},label)===label;
}

export async function runSessionAction(session:SessionManager,action?:string,args='',restoreDraft?:RestoreDraft):Promise<void> {
  const origin=new Origin(session);
  if(!action){
    const rows=Object.entries(actionLabels).filter(([key])=>key!=='abort-and-restore-queue'||restoreDraft).map(([key,label])=>({label,key}));
    action=(await vscode.window.showQuickPick(rows,{title:'OMP session actions'}))?.key;
    if(!action)return;
    origin.check();
  }
  const call=origin.call;
  switch(action){
    case 'model': case 'available-models': if(!await pickModel(call,action==='available-models'))return; break;
    case 'cycle-model': case 'cycle-thinking': {
      const result=await call({type:action==='cycle-model'?'cycle_model':'cycle_thinking_level'});
      if(!result) {void vscode.window.showInformationMessage('No other configured choice is available.');return;}
      break;
    }
    case 'thinking': {
      const state=await call<State>({type:'get_state'});
      const levels=state.thinkingLevels??(await call<{levels:string[]}>({type:'get_available_thinking_levels'})).levels;
      if(!levels.length)throw new Error('This model has no selectable thinking levels.');
      const configured=state.configuredThinkingLevel??state.thinkingLevel;
      const current=state.thinkingLevel&&configured!==state.thinkingLevel?`Current · effective ${state.thinkingLevel}`:'Current';
      const level=args.trim() || (await vscode.window.showQuickPick(levels.map(label=>({label,description:label===configured?current:undefined})),{title:'OMP thinking level'}))?.label;
      if(!level)return;
      if(!levels.includes(level))throw new Error(`The active model does not offer thinking level ${level}.`);
      await call({type:'set_thinking_level',level});break;
    }
    case 'fast': case 'slow': case 'auto-compaction': case 'retry': {
      const state=action==='retry'?undefined:await call<State>({type:'get_state'});
      if(action==='slow'&&!state?.slowModeSupported)throw new Error('Slow mode is unavailable for the current model.');
      const current=action==='fast'?state?.fastModeEnabled:action==='slow'?state?.slowModeEnabled:state?.autoCompactionEnabled;
      const scope=action==='slow'&&state?.slowModeScope==='global'?' (global setting)':action==='fast'&&current&&!state?.fastModeActive?' (enabled but inactive)':'';
      const mode=args.trim() || (await vscode.window.showQuickPick(['on','off'].map(word=>({label:word,description:current===(word==='on')?'Current':undefined})),{title:actionLabels[action]+scope}))?.label;
      if(!mode)return;
      if(mode!=='on'&&mode!=='off')throw new Error('Choose on or off.');
      const cmd={fast:'set_fast_mode',slow:'set_slow_mode','auto-compaction':'set_auto_compaction',retry:'set_auto_retry'}[action];
      const result=await call<{enabled:boolean;active?:boolean}|undefined>({type:cmd,enabled:mode==='on'});
      const enabled=result?.enabled??(mode==='on');
      void vscode.window.showInformationMessage(`${actionLabels[action]}: ${enabled?'on':'off'}${result?.active===undefined?'':result.active?' · active':' · not currently active'}.`);
      break;
    }
    case 'warming':case 'steering':case 'follow-up':case 'interrupt': {
      const cmd={warming:'set_cache_warming',steering:'set_steering_mode','follow-up':'set_follow_up_mode',interrupt:'set_interrupt_mode'}[action];
      const values=action==='warming'?['off','streaming','idle']:action==='interrupt'?['immediate','wait']:['all','one-at-a-time'];
      const state=action==='warming'?undefined:await call<State>({type:'get_state'});
      const current=action==='steering'?state?.steeringMode:action==='follow-up'?state?.followUpMode:state?.interruptMode;
      const mode=args.trim() || (await vscode.window.showQuickPick(values.map(label=>({label,description:current===label?'Current':undefined})),{title:actionLabels[action]}))?.label;
      if(!mode)return;
      if(!values.includes(mode))throw new Error(`Choose ${values.join(' or ')}.`);
      const result=await call<{mode:string}|undefined>({type:cmd,mode});
      void vscode.window.showInformationMessage(`${actionLabels[action]}: ${result?.mode??mode}.`);
      break;
    }
    case 'compact': {
      const customInstructions=args.trim()||await vscode.window.showInputBox({title:'Compact session context',prompt:'Optional compaction instructions; press Enter to compact.'});
      if(customInstructions===undefined)return;
      await call({type:'compact',...(customInstructions?{customInstructions}:{})},300_000);break;
    }
    case 'abort-retry':case 'abort-bash':case 'resume-turn':await call({type:{'abort-retry':'abort_retry','abort-bash':'abort_bash','resume-turn':'resume'}[action]});break;
    case 'abort-and-prompt': {
      const message=args||await vscode.window.showInputBox({title:'Interrupt current turn and submit a new prompt'});
      if(!message?.trim())return;
      if(resolveSlashCommand(message,session.getCommands()).kind!=='text')throw new Error('Submit slash commands in the composer; interrupt-and-prompt sends model input.');
      await call({type:'abort_and_prompt',message});break;
    }
    case 'abort-and-deliver-queue': {
      if(!await confirm('Interrupt and deliver','Interrupt the current turn and deliver queued input?'))return;
      const {aborted}=await call<{aborted:boolean}>({type:'abort_and_deliver_queue'});
      if(!aborted)void vscode.window.showInformationMessage('OMP did not interrupt a turn.');break;
    }
    case 'abort-and-restore-queue': {
      if(!restoreDraft)throw new Error('No originating draft is available.');
      if(!await confirm('Restore queue','Interrupt the current turn and withdraw queued input to this draft?'))return;
      type Row={text:string;images?:Image[]};
      const result=await call<{steering:Row[];followUp:Row[];truncated?:boolean;imagesDropped?:boolean}>({type:'abort_and_restore_queue'});
      const rows=[...result.steering,...result.followUp];
      if(rows.length)await restoreDraft(rows.map(row=>row.text).join('\n\n'),rows.flatMap(row=>row.images??[]));
      if(result.truncated||result.imagesDropped)void vscode.window.showWarningMessage(`OMP returned a limited queue snapshot (${[result.truncated?'some messages omitted':'',result.imagesDropped?'images omitted':''].filter(Boolean).join(', ')}).`);
      break;
    }
    case 'queue':await queueAction(origin,restoreDraft);return;
    case 'command-reports': {
      const store=reports.get(session);
      if(!store || store.generation!==session.generation || store.sessionId!==session.getSessionId()){
        void vscode.window.showInformationMessage('No command output has been received for this session.');return;
      }
      const chosen=await vscode.window.showQuickPick(store.entries.map((body,index)=>({
        label:excerpt(body,100).split('\n',1)[0] || 'OMP command output',
        description:`${index?'Earlier':'Latest'} · ${body.length.toLocaleString()} characters`,body,
      })),{title:'Recent OMP command output',matchOnDescription:true});
      if(chosen){origin.check();await showText('OMP command output',chosen.body);}
      return;
    }
    case 'goal': await goalAction(origin,args);return;
    case 'guided-goal': void vscode.window.showInformationMessage('Guided goal interviews require OMP’s interactive /guided-goal or the SDK kickoff helper. This RPC connection cannot enable its goal tool and submit a hidden interview kickoff. Use Goal to create an objective directly.');return;
    case 'todos':await todoAction(origin);return;
    case 'subagents':await subagents(origin);return;
    case 'btw':await sideQuestions(origin,args);return;
    case 'advisor': {
      const sub=args.trim()||await vscode.window.showQuickPick(['status','on','off','dump','dump raw'],{title:'OMP advisor'});
      if(!sub)return;
      origin.check();
      if(!session.getCommands().some(c=>c.name==='advisor'&&c.source==='builtin'))throw new Error('The built-in advisor command is not available.');
      // This is a host status/control action, not a composer send. Leave the user's pending attachments alone.
      await call({type:'prompt',message:`/advisor ${sub}`});return;
    }
    case 'session-stats': {
      const stats=await call<{sessionId:string;totalMessages:number;userMessages:number;assistantMessages:number;toolCalls:number;toolResults:number;tokens:Record<string,number>;premiumRequests:number;cost:number}>({type:'get_session_stats'});
      const state=await call<State>({type:'get_state'});
      const limit=state.usageLimit;
      await showText('Current session statistics',[
        `Session: ${stats.sessionId}`,`Model: ${state.model?`${state.model.provider}/${state.model.id}`:'none'}`,`Messages: ${stats.totalMessages} (${stats.userMessages} user, ${stats.assistantMessages} assistant)`,
        `Tool calls/results: ${stats.toolCalls}/${stats.toolResults}`,`Tokens: ${Object.entries(stats.tokens).map(([key,n])=>`${key} ${n}`).join(' · ')}`,`Premium requests: ${stats.premiumRequests}`,`Cost: $${stats.cost}`,
        ...(limit?[`Usage limit: ${limit.stage}${limit.allowanceLeftPercent===undefined?'':` (${limit.allowanceLeftPercent}% left)`}${limit.resetsAtSec?` · resets ${new Date(limit.resetsAtSec*1000).toLocaleString()}`:''}`]:[]),
      ].join('\n'));return;
    }
    default:throw new Error(`Unknown OMP session action: ${action}`);
  }
  origin.check();
  await session.refreshSessionState();
}

async function goalAction(origin:Origin,args:string) {
  const {goal}=await origin.call<{goal:Goal|null}>({type:'goal',op:'get'});
  const words=args.trim();
  const detail=goal?`${goal.status} · ${goal.tokensUsed.toLocaleString()} / ${goal.tokenBudget?.toLocaleString()??'unlimited'} tokens · ${goal.timeUsedSeconds}s\n${goal.objective}`:'No current goal';
  const options:{label:string;op:string;description?:string}[]=[{label:'Show goal',op:'get',description:goal?excerpt(goal.objective):detail}];
  if(!goal || goal.status==='complete'||goal.status==='dropped')options.push({label:'Create goal…',op:'create'});
  if(goal?.status==='active'||goal?.status==='budget-limited')options.push({label:'Pause goal',op:'pause'});
  if(goal?.status==='paused')options.push({label:'Resume goal',op:'resume'});
  if(goal)options.push({label:'Drop goal…',op:'drop'});
  let op:string|undefined,objective:string|undefined;
  if(words){
    const [verb]=words.split(/\s+/,1);
    if(verb==='budget')throw new Error('RPC can set a token budget when creating a goal, not change an existing budget.');
    if(verb==='show'||verb==='get')op='get';
    else if(['pause','resume','drop'].includes(verb))op=verb;
    else {op='create';objective=/^(set|create)(\s|$)/.test(words)?words.slice(verb.length).trim():words;}
  } else op=(await vscode.window.showQuickPick(options,{title:goal?`OMP goal — ${goal.status}`:'OMP goal',placeHolder:excerpt(detail)}))?.op;
  if(!op)return;
  origin.check();
  if(op==='get'){await showText('OMP goal',detail);return;}
  if(!options.some(option=>option.op===op))throw new Error(`Cannot ${op} ${goal?`a ${goal.status} goal`:'without a goal'}.`);
  if(op==='drop'&&!await confirm('Drop goal',`Permanently drop this OMP goal?\n\n${excerpt(goal?.objective)}\n${goal?.id}`))return;
  const cmd:Command={type:'goal',op};
  if(op==='create'){
    objective||=await vscode.window.showInputBox({title:'Create OMP goal',prompt:'Objective and success criteria'});
    if(!objective?.trim())return;
    const budget=await vscode.window.showInputBox({title:'Goal token budget',prompt:'Positive integer, or leave empty for no token limit',validateInput:s=>s&&(!/^\d+$/.test(s)||!Number.isSafeInteger(+s)||+s<1)?'Use a positive integer.':undefined});
    if(budget===undefined)return;
    cmd.objective=objective;if(budget)cmd.token_budget=+budget;
  }
  // RPC has no expectedGoalId precondition. Re-check after the last picker or
  // confirmation rather than applying a choice to a replacement on this pipe.
  const fresh=await origin.call<{goal:Goal|null}>({type:'goal',op:'get'});
  if(fresh.goal?.id!==goal?.id||fresh.goal?.status!==goal?.status)throw new Error('The OMP goal changed. Reopen Goal to choose an action for the current objective.');
  // Do not assume a state transition; the server may reject the operation.
  const result=await origin.call<{goal:Goal|null}>(cmd);
  void vscode.window.showInformationMessage(result.goal?`Goal ${result.goal.status}: ${excerpt(result.goal.objective)}`:'No active goal.');
}

async function todoAction(origin:Origin) {
  const {todoPhases:phases}=await origin.call<{todoPhases:Phase[]}>({type:'get_state'});
  type Row=vscode.QuickPickItem & {phase?:number;task?:number;manage?:boolean};
  const items:Row[]=[];
  for(const [phase,p] of phases.entries()) {
    items.push({label:p.name,kind:vscode.QuickPickItemKind.Separator},{label:'Manage phase…',phase,manage:true},{label:'Add task…',phase});
    for(const [task,t] of p.tasks.entries())items.push({label:t.content,description:t.status,detail:excerpt(t.details??t.notes?.join(' · ')),phase,task});
  }
  items.push({label:'Add a phase and task…'});
  const item=await vscode.window.showQuickPick(items,{title:'OMP phased todos',matchOnDetail:true});if(!item)return;
  origin.check();
  // This is a pending editor change, never a local task store. Avoid replacing a newer list opened by another actor.
  const next=phases.slice();
  if(item.phase===undefined){
    const name=await vscode.window.showInputBox({title:'New phase name'});if(!name?.trim())return;
    const content=await vscode.window.showInputBox({title:`First task — ${excerpt(name)}`});if(!content?.trim())return;
    next.push({name,tasks:[{content,status:'pending'}]});
  } else if(item.manage) {
    const phase=phases[item.phase];
    const action=await vscode.window.showQuickPick(['Rename phase…','Remove phase…'],{title:excerpt(phase.name)});
    if(!action)return;
    if(action==='Rename phase…'){
      const name=await vscode.window.showInputBox({title:'Rename phase',value:phase.name});
      if(!name?.trim())return;
      next[item.phase]={...phase,name};
    }else {
      if(!await confirm('Remove phase',`Remove ${excerpt(phase.name)} and its ${phase.tasks.length} tasks?`))return;
      next.splice(item.phase,1);
    }
  } else {
    const phase=phases[item.phase], tasks=phase.tasks.slice();
    if(item.task===undefined){
      const content=await vscode.window.showInputBox({title:`Add task — ${excerpt(phase.name)}`});if(!content?.trim())return;
      tasks.push({content,status:'pending'});
    } else {
      const t=tasks[item.task];
      const edit=await vscode.window.showQuickPick(['Show details and notes','Edit text…','Edit details…','Add note…','pending','in_progress','completed','abandoned','Remove task…'],{title:excerpt(t.content),placeHolder:t.status});
      if(!edit)return;
      if(edit==='Show details and notes'){
        origin.check();await showText(t.content,[`Status: ${t.status}`,t.details??'',...(t.notes??[])].join('\n\n'));return;
      }
      if(edit==='Edit text…'){
        const content=await vscode.window.showInputBox({title:'Edit task',value:t.content});if(!content?.trim())return;
        tasks[item.task]={...t,content};
      }else if(edit==='Edit details…'){
        const details=await vscode.window.showInputBox({title:'Task details',value:t.details??''});if(details===undefined)return;
        tasks[item.task]={...t,details};
      }else if(edit==='Add note…'){
        const note=await vscode.window.showInputBox({title:'Add a task note'});if(!note?.trim())return;
        tasks[item.task]={...t,notes:[...(t.notes??[]),note]};
      }else if(edit==='Remove task…'){
        if(!await confirm('Remove task',`Remove ${excerpt(t.content)}?`))return;
        tasks.splice(item.task,1);
      }else tasks[item.task]={...t,status:edit};
    }
    next[item.phase]={...phase,tasks};
  }
  const fresh=await origin.call<{todoPhases:Phase[]}>({type:'get_state'});
  if(!isDeepStrictEqual(fresh.todoPhases,phases))throw new Error('OMP todos changed during editing. Reopen the list before applying your edit.');
  await origin.call({type:'set_todos',phases:next});
}

type LiveView<T extends vscode.QuickPickItem> = {
  picker:vscode.QuickPick<T>;
  active:()=>boolean;
  redraw:(draw:()=>void)=>void;
  subscribe:(handler:(event:OmpRpcEvent)=>void)=>void;
};

/** Own the picker, its event listeners, and any in-flight rendering for exactly its visible lifetime. */
async function livePick<T extends vscode.QuickPickItem>(origin:Origin,title:string,setup:(view:LiveView<T>)=>Promise<void>):Promise<T|undefined> {
  origin.check();
  const picker=vscode.window.createQuickPick<T>();
  picker.title=title;picker.matchOnDescription=true;picker.matchOnDetail=true;
  const listeners:vscode.Disposable[]=[];
  let visible=true;
  let renderTimer:NodeJS.Timeout|undefined;
  try {
    return await new Promise<T|undefined>((resolve,reject)=>{
      listeners.push(picker.onDidAccept(()=>{const item=picker.selectedItems[0];if(item)resolve(item);}),
        picker.onDidHide(()=>resolve(undefined)),origin.session.onDidChange(()=>{if(!origin.current)resolve(undefined);}));
      picker.show();
      void setup({picker,active:()=>visible&&origin.current,redraw:draw=>{
        if(!visible||renderTimer)return;
        renderTimer=setTimeout(()=>{renderTimer=undefined;if(visible&&origin.current)draw();},50);
      },subscribe:handler=>{
        if(visible)listeners.push(origin.session.onWireEvent(event=>{if(visible&&origin.current)handler(event);}));
      }}).catch(reject);
    });
  } finally {
    visible=false;
    clearTimeout(renderTimer);
    for(const listener of listeners)listener.dispose();
    picker.dispose();
  }
}

type QueueRow = vscode.QuickPickItem & {lane:'steering'|'followUp'; index?:number; message?:string; reason?:string};
async function queueAction(origin:Origin,restoreDraft?:RestoreDraft) {
  const session=origin.session;
  const item=await livePick<QueueRow>(origin,'OMP message queue',async({picker,subscribe})=>{
    const draw=(q:QueueState)=>{
      const rows:QueueRow[]=[];
      for(const lane of ['steering','followUp'] as const){
        const seen=new Set<string>();
        for(const [index,message] of q[lane].entries()){
          const live=lane==='steering'&&index<q.liveSteered;
          const reason=live?'Already taken by the active turn':seen.has(message)?'Only the first matching pending message is addressable by OMP':undefined;
          rows.push({label:excerpt(message)||'(image)',description:`${lane==='steering'?'Steering':'Follow-up'} #${index+1}`,detail:reason,lane,index,message,reason});
          if(!live)seen.add(message);
        }
      }
      rows.push({label:'Send steering message…',lane:'steering'},{label:'Queue follow-up…',lane:'followUp'});
      picker.items=rows;
    };
    subscribe(event=>{
      if(event.type==='queue_update'&&Array.isArray(event.steering)&&Array.isArray(event.followUp)&&typeof event.liveSteered==='number'){
        draw({steering:event.steering,followUp:event.followUp,liveSteered:event.liveSteered});
      }
    });
    draw(session.getQueue());
  });
  if(!item)return;
  origin.check();
  if(item.reason){void vscode.window.showInformationMessage(item.reason);return;}
  if(item.index===undefined||item.message===undefined){
    const message=await vscode.window.showInputBox({title:item.label});
    if(message?.trim())await origin.call({type:item.lane==='steering'?'steer':'follow_up',message});
    return;
  }
  const choices=['Remove from queue'];
  if(restoreDraft)choices.unshift('Recall to draft');
  if(item.lane==='followUp')choices.push('Promote to steering');
  const choice=await vscode.window.showQuickPick(choices,{title:excerpt(item.message)});
  if(!choice)return;
  origin.check();
  if(choice==='Promote to steering'){
    const promoted=await session.promoteQueued(item.index,item.message);
    if(!promoted)void vscode.window.showInformationMessage('That follow-up is no longer addressable.');
  }else {
    const result=await session.removeQueued(item.lane,item.index,item.message);
    origin.check();
    if(!result.removed){void vscode.window.showInformationMessage('That message is no longer addressable.');return;}
    if(choice==='Recall to draft'&&restoreDraft){
      await restoreDraft(item.message,result.images??[]);
      if(result.imagesDropped)void vscode.window.showWarningMessage('OMP could not restore every attached image.');
    }
  }
}

type Child = {id:string;agent:string;description?:string;task?:string;status:string;sessionFile?:string;progress?:{lastActivity?:string}};
const openRosters=new WeakSet<SessionManager>();
async function subagents(origin:Origin) {
  if(openRosters.has(origin.session))throw new Error('A subagent picker is already open for this session.');
  openRosters.add(origin.session);
  let subscribed=false;
  try {
    await origin.call({type:'set_subagent_subscription',level:'progress'});
    subscribed=true;
    const row=await livePick<vscode.QuickPickItem&{child:Child}>(origin,'Running OMP subagents',async({picker,active,redraw,subscribe})=>{
      const roster=new Map<string,Child>(), touched=new Set<string>();let loading=true;
      const draw=()=>{
        picker.items=Array.from(roster.values(),child=>({label:excerpt(child.agent),description:excerpt(child.status),detail:`${child.id} · ${excerpt(child.description??child.task)}`,child}));
        picker.placeholder=roster.size?'Choose a child':'No running subagents';
      };
      subscribe(event=>{
        if(event.type==='subagent_lifecycle'){
          const p=event.payload as Child;
          if(loading)touched.add(p.id);
          if(p.status==='started')roster.set(p.id,{...p,status:'running'});else roster.delete(p.id);
          redraw(draw);
        }else if(event.type==='subagent_progress'){
          const p=event.payload as {agent:string;task?:string;sessionFile?:string;progress:Child};
          if(loading)touched.add(p.progress.id);
          roster.set(p.progress.id,{...roster.get(p.progress.id),...p.progress,agent:p.agent,sessionFile:p.sessionFile,task:p.task});
          redraw(draw);
        }
      });
      const {subagents:rows}=await origin.call<{subagents:Child[]}>({type:'get_subagents'});
      if(!active())return;
      for(const child of rows)if(!touched.has(child.id))roster.set(child.id,child);
      loading=false;touched.clear();draw();
    });
    if(!row)return;
    const child=row.child, subagentId=child.id;
    await origin.call({type:'set_subagent_subscription',level:'events'});
    let transcript='';
    const selected=await livePick<vscode.QuickPickItem&{action:string}>(origin,`${excerpt(child.agent)} · ${subagentId}`,async({picker,active,redraw,subscribe})=>{
      let cursor=0,reading=false,again=false,status=child.status,hint=child.description??child.task??'',problem='';
      const draw=()=>{
        const rows=[{action:'transcript',label:'Read transcript',description:problem,detail:excerpt(transcript.slice(-MAX_LINE))},
          {action:'details',label:'Task details',description:excerpt(status),detail:excerpt(hint)}];
        if(status==='running'||status==='pending'||status==='started')rows.push(
          {action:'steer',label:'Steer child…',detail:subagentId,description:''},{action:'cancel',label:'Cancel child…',detail:subagentId,description:''});
        picker.items=rows;
      };
      const readNew=async()=>{
        if(reading){again=true;return;}
        reading=true;
        try {
          do {
            again=false;
            const page=await origin.call<{reset:boolean;nextByte:number;messages:unknown[]}>({type:'get_subagent_messages',subagentId,fromByte:cursor});
            if(!active())return;
            if(page.reset)transcript='';
            // Only the recent transcript is presented; never project raw entries, tool images or base64.
            for(const msg of page.messages.slice(-100))transcript=(transcript+'\n'+describeMessage(msg)).slice(-65536);
            cursor=page.nextByte;problem='';
            draw();
          }while(again&&active());
        }catch(error){if(active()){problem=excerpt(String(error));draw();}}
        finally {reading=false;}
      };
      subscribe(event=>{
        if(event.type==='subagent_progress'){
          const p=event.payload as {task?:string;progress:Child};
          if(p.progress.id!==subagentId)return;
          status=p.progress.status;hint=p.progress.description??p.task??hint;redraw(draw);
        } else if(event.type==='subagent_lifecycle'){
          const p=event.payload as Child;if(p.id!==subagentId)return;
          status=p.status;hint=p.description??hint;redraw(draw);void readNew();
        } else if(event.type==='subagent_event'){
          const p=event.payload as {id:string;event:{type:string}};
          if(p.id===subagentId && (p.event.type==='message_end'||p.event.type==='agent_end'))void readNew();
        }
      });
      if(child.sessionFile)await readNew();else problem='No transcript file available yet';
      if(active())draw();
    });
    if(!selected)return;
    // Native input and confirmation are separate views; stop the raw event stream first.
    subscribed=false;
    await origin.call({type:'set_subagent_subscription',level:'off'});
    origin.check();
    if(selected.action==='transcript')await showText(`Recent transcript — ${subagentId}`,transcript.trimStart()||selected.description||'No transcript messages.');
    else if(selected.action==='details')await showText(`Task — ${subagentId}`,`${child.agent} · ${selected.description}\n${child.task??''}\n${selected.detail??''}`);
    else if(selected.action==='steer'){
      const message=await vscode.window.showInputBox({title:`Steer ${subagentId}`,prompt:'Message to the selected child, not the main agent'});
      if(message?.trim())await origin.call({type:'steer_subagent',subagentId,message});
    }else if(await confirm('Cancel child',`Stop subagent ${subagentId}?`)){
      const {cancelled}=await origin.call<{cancelled:boolean}>({type:'cancel_subagent',subagentId});
      if(!cancelled)void vscode.window.showInformationMessage('That subagent is no longer running.');
    }
  } finally {
    try {if(subscribed&&origin.current)await origin.call({type:'set_subagent_subscription',level:'off'});}
    finally {openRosters.delete(origin.session);}
  }
}

type Turn = {question:string;answer:string;status:string;updatedAt:number;error?:string};
type Topic = Turn & {id:string;followUps?:Turn[]};
const latest=(r:Topic):Turn=>r.followUps?.at(-1)??r;
type BtwRow=vscode.QuickPickItem&{record?:Topic;action?:string};

async function sideQuestions(origin:Origin,args:string) {
  let selected:Topic|undefined;
  const suggestions=new Map<string,{updatedAt:number;text:string}>();
  if(args.trim())selected=(await origin.call<{record:Topic}>({type:'btw',question:args})).record;
  for(;;){
    // Only retained while browsing this native picker. History remains owned by OMP.
    let record=selected;
    const view=await livePick<BtwRow>(origin,record?`BTW — ${excerpt(record.question)}`:'OMP side questions',async({picker,active,redraw,subscribe})=>{
      const topics=new Map<string,Topic>(), earlyDeltas=new Map<string,string>();
      let loading=true;
      const draw=()=>{
        if(record){
          const last=latest(record);
          const rows:BtwRow[]=[{action:'read',label:'Read conversation',description:last.status,detail:excerpt(last.error??last.answer)}];
          if(last.status==='running')rows.push({action:'cancel',label:'Cancel this side question'});
          else {
            rows.push({action:'follow',label:'Ask a follow-up…'},{action:'follow-inject',label:'Follow up and request a steering suggestion…'});
            if(last.status==='complete'&&last.answer.trim())rows.push({action:'inject',label:'Send to main session…',description:'Review and confirm first'});
          }
          rows.push({action:'back',label:'Back to side questions'});picker.items=rows;
        }else{
          const rows:BtwRow[]=[{action:'new',label:'Ask a side question…'},{action:'new-inject',label:'Ask and request a steering suggestion…'}];
          for(const r of topics.values()){
            const turn=latest(r);
            rows.push({record:r,label:excerpt(r.question),description:turn.status,detail:excerpt(turn.error??turn.answer)});
          }
          picker.items=rows;
        }
      };
      if(record)topics.set(record.id,record);
      const touched=new Set<string>();
      subscribe(event=>{
        if(event.type==='btw_record'){
          const r=event.record as Topic;if(record&&r.id!==record.id)return;
          if(loading)touched.add(r.id);
          if(typeof event.inject==='string')suggestions.set(r.id,{updatedAt:latest(r).updatedAt,text:event.inject});
          else suggestions.delete(r.id);
          topics.set(r.id,r);earlyDeltas.delete(r.id);if(record)record=r;
        }else if(event.type==='btw_delta'){
          const id=event.recordId as string;
          if(typeof event.delta!=='string'||(record&&id!==record.id))return;
          const r=topics.get(id);
          if(!r){if(loading)earlyDeltas.set(id,((earlyDeltas.get(id)??'')+event.delta.slice(-MAX_LINE)).slice(-MAX_LINE));return;}
          // Copy just the evolving turn; RPC frame objects can have other listeners.
          const turn={...latest(r),answer:(latest(r).answer.slice(-MAX_LINE)+event.delta.slice(-MAX_LINE)).slice(-MAX_LINE)};
          const updated=r.followUps?.length?{...r,followUps:[...r.followUps.slice(0,-1),turn]}:{...r,...turn};
          topics.set(id,updated);if(record)record=updated;
          if(loading)touched.add(id);
        }else return;
        redraw(draw);
      });
      const {records}=await origin.call<{records:Topic[]}>({type:'get_btw_history'});
      if(!active())return;
      for(const r of records){
        if(record&&r.id!==record.id||touched.has(r.id))continue;
        const delta=earlyDeltas.get(r.id);
        const turn=latest(r);
        // Snapshot can already include the buffered delta. Do not append to a completed answer.
        let merged=r;
        if(delta&&turn.status==='running'&&!turn.answer.endsWith(delta)){
          const change={...turn,answer:(turn.answer.slice(-MAX_LINE)+delta).slice(-MAX_LINE)};
          merged=r.followUps?.length?{...r,followUps:[...r.followUps.slice(0,-1),change]}:{...r,...change};
        }
        topics.set(r.id,merged);if(record)record=merged;
      }
      loading=false;touched.clear();earlyDeltas.clear();draw();
    });
    if(!view)return;
    origin.check();
    if(view.record){selected=view.record;continue;}
    if(view.action==='back'){selected=undefined;continue;}
    if(view.action==='new'||view.action==='new-inject'||view.action==='follow'||view.action==='follow-inject'){
      const question=await vscode.window.showInputBox({title:record?'BTW follow-up':'New BTW question',prompt:'Sent only to the side conversation'});
      if(!question?.trim())return;
      const result=await origin.call<{record:Topic}>({type:'btw',question,...(record?{recordId:record.id}:{}),...(view.action.endsWith('-inject')?{inject:true}:{})});
      selected=result.record;continue;
    }
    if(!record)return;
    if(view.action==='cancel'){
      const {cancelled}=await origin.call<{cancelled:boolean}>({type:'btw_cancel',recordId:record.id});
      if(!cancelled)void vscode.window.showInformationMessage('That side question is no longer running.');
      return;
    }
    if(view.action==='read'){
      // Streaming views keep only a preview. Ask OMP for the complete current record on explicit open.
      const {records}=await origin.call<{records:Topic[]}>({type:'get_btw_history'});
      const full=records.find(r=>r.id===record!.id);
      if(!full)throw new Error('That BTW topic is no longer available.');
      await showText(`BTW — ${full.id}`,[full,...(full.followUps??[])].map(turn=>`${turn.question}\n\n${turn.answer||'No answer yet.'}${turn.error?`\n${turn.error}`:''}\n[${turn.status}]`).join('\n\n'));return;
    }
    if(view.action==='inject'){
      const answer=latest(record).answer;
      const close=answer.lastIndexOf('</inject>'), open=close<0?-1:answer.lastIndexOf('<inject>',close-8);
      const native=suggestions.get(record.id);
      const suggestion=native && native.updatedAt===latest(record).updatedAt ? native.text :
        open<0?answer:answer.slice(open+8,answer.indexOf('</inject>',open+8)).trim();
      const message=await vscode.window.showInputBox({title:'Review message to main session',prompt:'Press Enter to send this text as steering input',value:suggestion});
      if(message?.trim())await origin.call({type:'steer',message});
      return;
    }
  }
}

// Keep full output only in the host, scoped to the session that produced it.
// A single large result is bounded by the negotiated frame limit; evict older
// results first. No command transcripts are persisted or written to a log.
const reports=new WeakMap<SessionManager,{generation:number;sessionId:string|undefined;size:number;entries:string[]}>();

/** Allowlisted, bounded notices only. Never stringify arbitrary raw frames into the webview. */
export function sessionNotice(event:OmpRpcEvent,session?:SessionManager):{severity:'info'|'warning'|'error';text:string}|undefined {
  let severity:'info'|'warning'|'error'='info',text:string;
  switch(event.type){
    case 'command_output': {
      const body=event.text;
      if(typeof body!=='string'||!body||/^(?:Share URL:|Failed to share session:)/m.test(body))return;
      if(session){
        let store=reports.get(session);
        if(!store||store.generation!==session.generation||store.sessionId!==session.getSessionId()){
          store={generation:session.generation,sessionId:session.getSessionId(),size:0,entries:[]};reports.set(session,store);
        }
        while(store.entries.length && (store.entries.length>=12||store.size+body.length>524288))store.size-=store.entries.pop()!.length;
        store.entries.unshift(body);store.size+=body.length;
      }
      text=`OMP command output:\n${excerpt(body,1400)}${body.length>1400&&session?'\nSession actions → Read command output for the full report.':''}`;
      break;
    }
    case 'notice': severity=event.level==='warning'||event.level==='error'?event.level:'info';text=excerpt(event.message,2048);break;
    case 'extension_error':severity='error';text=`OMP extension ${excerpt(event.event)}: ${excerpt(event.error)}`;break;
    case 'rpc_frame_error':severity='error';text=`OMP could not deliver ${excerpt(event.originalType)||'an event'}: ${excerpt(event.error)}`;break;
    case 'thinking_level_changed':text=`Thinking: ${excerpt(event.configured??event.thinkingLevel)||'off'}${event.resolved?` · resolved ${excerpt(event.resolved)}`:''}`;break;
    case 'auto_compaction_start':case 'manual_compaction_start':text=`Compaction started${event.reason?`: ${excerpt(event.reason)}`:''}.`;break;
    case 'auto_compaction_end':case 'manual_compaction_end':
      severity=event.errorMessage&&!event.skipped&&!event.aborted?'error':event.aborted?'warning':'info';
      text=`Compaction ${event.aborted?'cancelled':event.skipped?'skipped':event.errorMessage?'failed':'finished'}${event.errorMessage?`: ${excerpt(event.errorMessage)}`:''}${event.willRetry?' · retrying':''}`;break;
    case 'auto_retry_start':severity='warning';text=`Retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs} ms: ${excerpt(event.errorMessage)}`;break;
    case 'auto_retry_end':severity=event.success?'info':'error';text=event.success?'Retry succeeded':`Retry stopped: ${excerpt(event.finalError)||'no further attempts'}`;break;
    case 'retry_fallback_applied':severity='warning';text=`Retry model changed from ${excerpt(event.from)} to ${excerpt(event.to)}${event.reason?`: ${excerpt(event.reason)}`:''}`;break;
    case 'retry_fallback_succeeded':text=`Fallback model succeeded: ${excerpt(event.model)}`;break;
    case 'cache_warming_start':text=`Cache warming: ${excerpt(event.provider)}/${excerpt(event.model)} (${excerpt(event.phase)})`;break;
    case 'cache_warming_end':severity=event.outcome==='error'?'warning':'info';text=`Cache warming: ${excerpt(event.outcome)}${event.warmingStopReason?` — ${excerpt(event.warmingStopReason)}`:''}`;break;
    case 'advisor_cost_changed':text='Advisor usage changed. See /advisor status for details.';break;
    case 'advisor_yielded':text='Advisor yielded.';break;
    case 'message_end':{
      const m=event.message as {customType?:string}|undefined;if(m?.customType!=='advisor')return;
      text=`Advisor note — ${describeMessage(m,1900)}`;break;
    }
    case 'ttsr_triggered':text=`Rules triggered: ${Array.isArray(event.rules)?event.rules.slice(0,6).map(r=>excerpt(r?.name,80)).join(', '):''}`;break;
    case 'todo_reminder':text=`Todo reminder ${event.attempt}/${event.maxAttempts}`;break;
    case 'todo_auto_clear':text='OMP cleared completed todos.';break;
    case 'goal_updated':{const goal=event.goal as Goal|null;text=goal?`Goal ${goal.status}: ${excerpt(goal.objective)}`:'Goal cleared.';break;}
    case 'queue_update':text=`Queue: ${Array.isArray(event.steering)?event.steering.length:0} steering · ${Array.isArray(event.followUp)?event.followUp.length:0} follow-up`;break;
    case 'config_warnings_changed':severity='warning';text='OMP configuration warnings changed.';break;
    case 'config_update':text=`Session configuration updated${event.thinkingLevel?` · thinking ${excerpt(event.thinkingLevel)}`:''}`;break;
    default:return;
  }
  return text?{severity,text:excerpt(text,2048)}:undefined;
}
