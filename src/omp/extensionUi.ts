import type { DefaultTreeAdapterTypes as Tree, parse as ParseHtml } from 'parse5';
import * as vscode from 'vscode';

interface UiSession {
  readonly generation: number;
  call<T>(command: {type: string; [field: string]: unknown}, timeoutMs?: number): Promise<T>;
  sendUiResponse(id: string, response: Record<string, unknown>): void;
}
type Bag = Record<string, unknown>;
const record = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string';
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(string);
const optional = (v: unknown) => string(v) ? v : undefined;
const integer = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined;
type Identity = {tabId: string; generation: number};
type Option = {label: string; description?: string; preview?: string};
type Ask = {id: string; question: string; header?: string; options: Option[]; multi: boolean; recommended?: number};
type Choice = {kind: 'choice'; name: string; label: string; required: boolean; multi: boolean; select: boolean; other: boolean; options: {value: string; label: string; checked: boolean; disabled: boolean}[]};
type Text = {kind: 'text'; name: string; label: string; required: boolean; inputType: string; value: string; placeholder?: string; pattern?: string; min?: string; max?: string; step?: string; minLength?: number; maxLength?: number; rows?: number};
type Card = {kind: 'card'; name: string; label: string; yes: string; no: string};
type Field = Choice | Text | Card;
type Block = Field | {kind: 'context'; text: string; style: 'paragraph'|'heading'|'pre'}
  | {kind: 'section'; label: string} | {kind: 'endSection'};
type FormModel = {blocks: Block[]; hidden: [string, string][]};
type QuestionBody =
  | {method: 'select'; title: string; options: string[]; optionDetails?: {description?:string}[]; initialIndex?: number; selectionMarker?: 'radio'|'checkbox'; checkedIndices?: number[]; markableCount?: number}
  | {method: 'confirm'; title: string; message: string}
  | {method: 'input'; title: string; placeholder?: string; secret: boolean}
  | {method: 'editor'; title: string; prefill?: string; promptStyle: boolean}
  | {method: 'ask'; questions: Ask[]}
  | {method: 'form'; form: FormModel};
export type UiQuestion = Identity & {id: string; createdAt: number; timeoutMs?: number} & QuestionBody;
export type UiPresentation = Identity & (
  | {type: 'uiQuestion'; question: UiQuestion | null}
  | {type: 'notify'; message: string; notifyType: 'info'|'warning'|'error'}
  | {type: 'setStatus'; statusKey: string; statusText?: string}
  | {type: 'setWidget'; widgetKey: string; widgetLines?: string[]; widgetPlacement?: 'aboveEditor'|'belowEditor'}
  | {type: 'setTitle'; title: string}
  | {type: 'set_editor_text'; text: string}
  | {type: 'open_url'; url: string; launchUrl?: string; instructions?: string}
);

// parse5 builds only data. Unlike DOMParser(text/html), it cannot fetch images/frames,
// register custom elements or load CSS. No source element, attribute bag, or HTML is sent to the webview.
const omitted = new Set('script style template noscript head iframe link meta object embed base button audio video source math frame frameset'.split(' '));
const inputTypes = new Set('text email password search tel url number range date month week time datetime-local color'.split(' '));
const hasTag = (n: Tree.Node): n is Tree.Element => 'tagName' in n;
const attr = (el: Tree.Element, name: string) => el.attrs.find(a => a.name === name && !a.prefix)?.value;
const present = (el: Tree.Element, name: string) => attr(el,name) !== undefined;
const compact = (s: string) => s.replace(/\s+/g,' ').trim();
function textOf(root: Tree.Node, withControls = false): string {
  let text = ''; const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if ('value' in n) { text += n.value; continue; }
    if (hasTag(n)) {
      if (omitted.has(n.tagName) || present(n,'hidden') || (!withControls && ['input','textarea','select','card'].includes(n.tagName))) continue;
      if (n.tagName === 'img') { text += attr(n,'alt') ?? ''; continue; }
      if (n.tagName === 'svg') {
        const title = n.childNodes.find((k): k is Tree.Element => hasTag(k) && k.tagName === 'title');
        text += attr(n, 'aria-label') ?? title?.childNodes.filter(k => 'value' in k).map(k => k.value).join('') ?? '';
        continue;
      }
      if (['p','br','h1','h2','h3','div','li','tr','td','th'].includes(n.tagName)) text += ' ';
    }
    if ('childNodes' in n) for (let i=n.childNodes.length-1;i>=0;i--) stack.push(n.childNodes[i]);
  }
  return text;
}
function parseForm(html: string): FormModel {
  // Most sessions never show an HTML form. Initialize the inert parser only on demand.
  const parse: typeof ParseHtml = require('parse5').parse;
  const doc = parse(html);
  const walk = (root: Tree.Node, visit:(n:Tree.Node,depth:number)=>boolean|void) => {
    const stack: [Tree.Node,number][] = [[root,0]];
    while(stack.length) {
      const [n,d] = stack.pop()!;
      if (hasTag(n) && (omitted.has(n.tagName) || present(n,'hidden') && !(n.tagName==='input' && attr(n,'type')?.toLowerCase()==='hidden'))) continue;
      if (visit(n,d) === false || !('childNodes' in n)) continue;
      for(let i=n.childNodes.length-1;i>=0;i--) stack.push([n.childNodes[i],d+1]);
    }
  };
  let firstForm: Tree.Element|undefined;
  walk(doc,n=>{ if(firstForm) return false; if(hasTag(n) && n.tagName==='form'){firstForm=n;return false;} });
  const root = firstForm ?? doc;
  const labels = new Map<string, string>();
  walk(root,n=>{ if(hasTag(n) && n.tagName==='label'){const target=attr(n,'for'); if(target && !labels.has(target)) labels.set(target,compact(textOf(n)));} });
  // RPC formDialog sends raw HTML, not the labels computed by OMP's table parser.
  // Preserve the row/column association as text when flattening a table into native controls.
  type TableLabel = {cell: string; fallback: string; caption: string; rowParts?: string[]};
  const tableLabels = new WeakMap<Tree.Element, TableLabel>();
  function indexTable(table: Tree.Element) {
    type Cell = {node: Tree.Element; text: string; controls: {node: Tree.Element; group?: string}[]};
    const rows: Cell[][] = [];
    const labeledRows = new Map<string, number>();
    const horizontal = new Set<string>();
    let merged = false;
    walk(table, n => {
      if (!hasTag(n)) return;
      if (n !== table && n.tagName === 'table') return false;
      if (n.tagName !== 'tr') return;
      const cells: Cell[] = [];
      const groups = new Set<string>();
      for (const cell of n.childNodes) {
        if (!hasTag(cell) || !['td','th'].includes(cell.tagName)) continue;
        merged ||= ['rowspan','colspan'].some(key => {
          const span = Number.parseInt(attr(cell,key) ?? '1',10);
          return Number.isFinite(span) && span !== 1;
        });
        const controls: Cell['controls'] = [];
        walk(cell, control => {
          if (!hasTag(control)) return;
          if (control.tagName === 'table') return false;
          if (!['input','select','textarea'].includes(control.tagName)) return;
          const type = attr(control,'type')?.toLowerCase();
          if (control.tagName === 'input' && ['hidden','button','file','image','reset','submit'].includes(type ?? '')) return false;
          const group = control.tagName === 'input' && (type === 'checkbox' || type === 'radio')
            ? `${type}\0${attr(control,'name') ?? ''}` : undefined;
          if (group !== undefined) {
            if (groups.has(group)) horizontal.add(group);
            groups.add(group);
          }
          controls.push({node:control,group});
          return false;
        });
        cells.push({node:cell,text:compact(textOf(cell)),controls});
      }
      if (cells.some(c => !c.controls.length && c.text)) {
        for (const key of groups) labeledRows.set(key, (labeledRows.get(key) ?? 0) + 1);
      }
      rows.push(cells);
      return false;
    });
    const vertical = (key?: string) => !merged && key !== undefined && !horizontal.has(key) && (labeledRows.get(key) ?? 0) > 1;
    let headers: string[] = [];
    for (const cells of rows) {
      if (cells.every(c => c.node.tagName === 'th' && !c.controls.length)) {
        headers = cells.map(c => c.text);
        continue;
      }
      const parts = cells.filter(c => !c.controls.length && c.text).map(c => c.text);
      const text = parts.join(' · ');
      const optionRow = text && cells.some(c => c.controls.length) && cells.every(c => c.controls.every(control => vertical(control.group)));
      cells.forEach((cell,column) => {
        const header = headers[column] ?? '';
        for (const control of cell.controls) {
          const byRow = vertical(control.group);
          tableLabels.set(control.node, {
            cell: cell.text, caption: byRow ? header : text,
            fallback: byRow ? text || cells.filter(c => c !== cell && c.text).map(c => c.text).join(' · ') || header : header,
            rowParts: optionRow ? parts : undefined,
          });
        }
      });
    }
  }
  const form:FormModel = {blocks:[],hidden:[]}; const groups = new Map<string, Choice>();
  let prose = ''; const flush = () => { const text=compact(prose); if(text) form.blocks.push({kind:'context',style:'paragraph',text}); prose=''; };
  function read(n:Tree.Node, wrapper:string|undefined, disabled:boolean, depth:number) {
    if ('value' in n) { prose += n.value; return; }
    if (!('childNodes' in n)) return;
    if(depth > 256) throw new Error('Form nesting is too deep');
    if(hasTag(n)) {
      const tag=n.tagName; const name=attr(n,'name')??'';
      if(omitted.has(tag) || (present(n,'hidden') && !(tag==='input' && attr(n,'type')?.toLowerCase()==='hidden'))) return;
      disabled ||= present(n,'disabled');
      if (tag === 'table') indexTable(n);
      if(tag==='img' || tag==='svg') { prose += ` ${compact(textOf(n))} `; return; }
      if (tag === 'fieldset') {
        flush();
        const legend = n.childNodes.find((c): c is Tree.Element => hasTag(c) && c.tagName === 'legend');
        form.blocks.push({kind: 'section', label: legend ? compact(textOf(legend)) : attr(n, 'aria-label') ?? ''});
        for (const child of n.childNodes) if (child !== legend) read(child, wrapper, disabled, depth+1);
        flush();
        form.blocks.push({kind: 'endSection'});
        return;
      }
      if(tag==='label') {
        if (attr(n,'for')) { if (!n.childNodes.some(hasTag)) return; }
        const label=compact(textOf(n)); let controls=false;
        walk(n,child=>{if(hasTag(child) && ['input','select','textarea'].includes(child.tagName)){ read(child,label,disabled,depth+1); controls=true; return false; }});
        if(!controls && !attr(n,'for')) prose += ` ${label} `;
        return;
      }
      if(tag==='booldeck') {
        flush(); walk(n,c=>{if(!hasTag(c) || c.tagName!=='card') return; const cardName=attr(c,'name')??'';
          form.blocks.push({kind:'card',name:cardName,label:compact(c.childNodes.map(k=>textOf(k)).join(' '))||cardName,yes:compact(attr(c,'yes')||attr(n,'yes')||'Yes'),no:compact(attr(c,'no')||attr(n,'no')||'No')});return false;}); return;
      }
      if(['input','select','textarea'].includes(tag)) {
        flush(); const type=(attr(n,'type')??'text').toLowerCase(); const value=attr(n,'value');
        const table = tableLabels.get(n);
        const named = wrapper || labels.get(attr(n,'id')??'') || attr(n,'aria-label') || attr(n,'title') || table?.cell || '';
        const label = table?.rowParts
          ? (named && !table.rowParts.includes(named) ? [named, ...table.rowParts] : table.rowParts).join(' · ')
          : named || table?.fallback || '';
        const required=present(n,'required');
        if(tag==='input' && (type==='radio' || type==='checkbox')) {
          const key=`${type}\0${name}`; let group=groups.get(key);
          if(!group) {group={kind:'choice',name,label:table?.caption || name,required:false,multi:type==='checkbox',other:false,select:false,options:[]};groups.set(key,group);form.blocks.push(group);}
          group.options.push({label:label || value || name,value:value??'on',disabled,checked:present(n,'checked')});group.required ||= required && !disabled;return;
        }
        if(disabled) return;
        if(tag==='select') {
          const field:Choice={kind:'choice',name,label:label || name,required,multi:present(n,'multiple'),select:true,other:false,options:[]};
          walk(n,o=>{if(!hasTag(o) || o.tagName!=='option')return; const shown=compact(textOf(o));const p=o.parentNode;
            field.options.push({label:attr(o,'label')||shown,value:attr(o,'value')??shown,checked:present(o,'selected'),disabled:present(o,'disabled')||!!p&&hasTag(p)&&p.tagName==='optgroup'&&present(p,'disabled')});return false;});
          form.blocks.push(field);return;
        }
        if(tag==='input' && type==='hidden'){if(name)form.hidden.push([name,value??'']);return;}
        if(tag==='input' && ['submit','button','image','reset','file'].includes(type))return;
        const size = (key:string) => {const raw=attr(n,key); return raw && /^\d+$/.test(raw) ? integer(Number(raw)) : undefined;};
        form.blocks.push({kind:'text',name,label:label || name.replace(/[_-]+/g,' '),required,inputType:tag==='textarea'?'textarea':inputTypes.has(type)?type:'text',value:tag==='textarea'?textOf(n,true):value??'',placeholder:attr(n,'placeholder'),pattern:attr(n,'pattern'),min:attr(n,'min'),max:attr(n,'max'),step:attr(n,'step'),minLength:size('minlength'),maxLength:size('maxlength'),rows:size('rows')});return;
      }
      if(tag==='pre' || /^(h[1-6]|legend|summary)$/.test(tag)) {flush();const text=textOf(n);if(text.trim())form.blocks.push({kind:'context',style:tag==='pre'?'pre':'heading',text:tag==='pre'?text:compact(text)});return;}
      if(['p','div','br','hr','tr','li'].includes(tag)) flush();
    }
    for(const child of n.childNodes) read(child,wrapper,disabled,depth+1);
    if(hasTag(n) && ['p','div','tr','li'].includes(n.tagName)) flush();
  }
  read(root,undefined,false,0);flush();
  for(const group of groups.values()) group.other=group.options.length>1 && !group.options.some(o=>/^\s*other\b/i.test(o.label));
  return form;
}
function questionBody(e:Bag):QuestionBody|undefined {
  const title = optional(e.title);
  switch(e.method){
    case 'confirm': if(title!==undefined && string(e.message))return {method:e.method,title,message:e.message};break;
    case 'input': if(title!==undefined)return {method:e.method,title,secret:e.secret===true,placeholder:optional(e.placeholder)};break;
    case 'editor': if(title!==undefined)return {method:e.method,title,prefill:optional(e.prefill),promptStyle:e.promptStyle===true};break;
    case 'select': if(title!==undefined && strings(e.options))return {method:e.method,title,options:e.options,optionDetails:Array.isArray(e.optionDetails)?e.optionDetails.map(d=>({description:record(d)?optional(d.description):undefined})):undefined,initialIndex:integer(e.initialIndex),selectionMarker:e.selectionMarker==='radio'||e.selectionMarker==='checkbox'?e.selectionMarker:undefined,checkedIndices:Array.isArray(e.checkedIndices)?e.checkedIndices.filter((n):n is number=>integer(n)!==undefined):undefined,markableCount:integer(e.markableCount)};break;
    case 'ask': {
      if(!Array.isArray(e.questions))break;const questions:Ask[]=[];
      for(const q of e.questions){if(!record(q)||!string(q.id)||!string(q.question)||!Array.isArray(q.options))return;
        const options:Option[]=[];for(const o of q.options){if(!record(o)||!string(o.label))return;options.push({label:o.label,description:optional(o.description),preview:optional(o.preview)});}
        questions.push({id:q.id,question:q.question,header:optional(q.header),options,multi:q.multi===true,recommended:integer(q.recommended)});
      }return {method:e.method,questions};
    }
    case 'form': if(string(e.html))return {method:e.method,form:parseForm(e.html)};break;
  }
}
function validValue(f:Field,v:unknown):boolean {
  if(f.kind==='card')return v===undefined || typeof v==='boolean';
  if(f.kind==='text'){
    const numeric=f.inputType==='number'||f.inputType==='range';
    if(v===undefined||v==='') return !f.required;
    if(numeric) return typeof v==='number' && Number.isFinite(v) && !(f.min && v<Number(f.min)) && !(f.max && v>Number(f.max));
    if(!string(v) || f.required && !v.trim())return false;
    if(!v.trim())return true;
    if(f.inputType==='email' && !/^[^\s@]+@[^\s@]+$/.test(v))return false;
    if(f.inputType==='url')try{new URL(v);}catch{return false;}
    // HTML pattern validation runs in Chromium's native input, not as attacker-supplied RegExp on the extension host.
    return (f.minLength===undefined || v.length>=f.minLength) && (f.maxLength===undefined || v.length<=f.maxLength);
  }
  if(v===undefined)return !f.required;
  const array=f.multi && f.options.length>1;
  if(array ? !strings(v) : !string(v))return false;
  const values=Array.isArray(v)?v:[v]; if(!values.length && f.required)return false;
  if(new Set(values).size!==values.length)return false;
  // Match once against both sets: a disabled duplicate must not mask an enabled value.
  const enabled = new Set<string>(), disabled = new Set<string>();
  for (const option of f.options) (option.disabled ? disabled : enabled).add(option.value);
  let usedOther = false;
  for (const value of values) {
    if (enabled.has(value)) continue;
    if (disabled.has(value) || !f.other || usedOther || !string(value) || !value.trim()) return false;
    usedOther = true;
  }
  return true;
}
function validForm(form:FormModel,data:unknown):data is Bag {
  if(!record(data))return false;
  const hidden=new Map(form.hidden);const fields=new Map<string,Field[]>();
  for (const f of form.blocks) {
    if (!('name' in f) || !f.name) continue;
    const row = fields.get(f.name);
    if (row) row.push(f);
    else fields.set(f.name, [f]);
  }
  for(const name of Object.keys(data))if(!fields.has(name) && (!hidden.has(name)||hidden.get(name)!==data[name]))return false;
  for(const [name,own] of fields){const value=Object.hasOwn(data,name)?data[name]:undefined;
    if(!own.some(f=>validValue(f,value) || hidden.has(name) && value===hidden.get(name) && validValue(f,undefined)))return false;
  }return true;
}
function accepted(q:UiQuestion,a:unknown): a is Bag {
  if(!record(a) || Object.keys(a).length!==1)return false;
  if(Object.hasOwn(a,'cancelled'))return a.cancelled===true;
  switch(q.method){
    case 'confirm':return typeof a.confirmed==='boolean';
    case 'input':case 'editor':return string(a.value);
    case 'select':return string(a.value)&&q.options.includes(a.value);
    case 'form':return validForm(q.form,a.data);
    case 'ask':return Array.isArray(a.answers) && a.answers.length===q.questions.length && a.answers.every((row,i)=>{
      const question=q.questions[i]; if(!record(row)||row.id!==question.id||!strings(row.selectedOptions)||Object.keys(row).some(k=>!['id','selectedOptions','customInput'].includes(k)))return false;
      if(row.customInput!==undefined && !string(row.customInput))return false;
      const opts=row.selectedOptions;return (question.multi || opts.length+(row.customInput?.trim()?1:0)<=1) && new Set(opts).size===opts.length && opts.every(v=>question.options.some(o=>o.label===v));
    });
  }
}
function safeLink(value:unknown,loopbackOnly=false):string|undefined {
  if(!string(value))return;try{const url=new URL(value);const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
    if(url.username||url.password||(!loopback && loopbackOnly)||!(url.protocol==='https:' || (url.protocol==='http:' && loopback)))return;return url.href;
  }catch{return;}
}
interface Pending {q:UiQuestion; timer?:NodeJS.Timeout; native?:vscode.CancellationTokenSource}
interface Origin {session:UiSession; generation:number; pending:Map<string,Pending>; login?:{guard:()=>boolean; hasUrl:boolean}}
export class ExtensionUi {
  private origins = new Map<string,Origin>();
  constructor(private readonly getSession:(tabId:string)=>UiSession|undefined, private readonly emit:(e:UiPresentation)=>void){}
  private origin(tab:string,gen:number,create=false){const s=this.getSession(tab);if(!s||s.generation!==gen)return;
    let o=this.origins.get(tab);if(o && (o.session!==s || o.generation!==gen)){this.clear(tab);o=undefined;}
    if(!o && create){o={session:s,generation:gen,pending:new Map()};this.origins.set(tab,o);}return o;
  }
  clear(tab:string):void {const o=this.origins.get(tab);if(!o)return;this.origins.delete(tab);for(const p of o.pending.values())this.cleanup(p);o.pending.clear();}
  dispose():void {for(const tab of this.origins.keys())this.clear(tab);}
  private cleanup(p:Pending){clearTimeout(p.timer);p.native?.cancel();p.native?.dispose();}
  current(tab:string,gen:number):UiQuestion|null {const o=this.origin(tab,gen);if(o)for(const p of o.pending.values())if(!p.native)return p.q;return null;}
  private changed(tabId:string,generation:number){this.emit({tabId,generation,type:'uiQuestion',question:this.current(tabId,generation)});}
  private remove(o:Origin,p:Pending){const {tabId,generation,id}=p.q;const front=this.current(tabId,generation)===p.q;o.pending.delete(id);this.cleanup(p);if(front)this.changed(tabId,generation);}
  answer(tabId:string,generation:number,id:string,answer:unknown):boolean {
    if (!vscode.workspace.isTrusted) return false;
    const o=this.origin(tabId,generation), p=o?.pending.get(id);if(!o||!p||p.native||this.current(tabId,generation)!==p.q||!accepted(p.q,answer))return false;
    if(p.q.timeoutMs!==undefined && Date.now()-p.q.createdAt>=p.q.timeoutMs){this.remove(o,p);return false;}
    this.remove(o,p);if(this.origin(tabId,generation)!==o)return false;o.session.sendUiResponse(id,answer);return true;
  }
  onWireEvent(tabId:string,generation:number,e:Bag):void {
    if (!vscode.workspace.isTrusted || e.type !== 'extension_ui_request' || !string(e.method) || !string(e.id) || !e.id) return;
    const o=this.origin(tabId,generation,true);if(!o)return;const identity={tabId,generation};const type=e.method;
    switch(type){
      case 'cancel': {const p=string(e.targetId)?o.pending.get(e.targetId):undefined;if(p)this.remove(o,p);return;}
      case 'setTitle': if(string(e.title))this.emit({...identity,type,title:e.title});return;
      case 'set_editor_text':if(string(e.text))this.emit({...identity,type,text:e.text});return;
      case 'setStatus':if(string(e.statusKey) && (e.statusText===undefined||string(e.statusText)))this.emit({...identity,type,statusKey:e.statusKey,statusText:e.statusText});return;
      case 'setWidget':if(string(e.widgetKey) && (e.widgetLines===undefined||strings(e.widgetLines)))this.emit({...identity,type,widgetKey:e.widgetKey,widgetLines:e.widgetLines,widgetPlacement:e.widgetPlacement==='belowEditor'?'belowEditor':'aboveEditor'});return;
      case 'notify':if(string(e.message))this.emit({...identity,type,message:e.message,notifyType:e.notifyType==='error'||e.notifyType==='warning'?e.notifyType:'info'});return;
      case 'open_url':{const url=safeLink(e.url);if(url && (!o.login || o.login.guard())){if(o.login)o.login.hasUrl=true;this.emit({...identity,type,url,launchUrl:safeLink(e.launchUrl,true),instructions:optional(e.instructions)});}return;}
    }
    if (o.pending.has(e.id)) return;
    if (!['select','confirm','input','editor','ask','form'].includes(type)) {
      // New dialog variants must not hang the engine or acquire a host action by name.
      o.session.sendUiResponse(e.id, {cancelled:true});
      return;
    }
    let body:QuestionBody|undefined;try{body=questionBody(e);}catch{ /* A malformed/too-deep form cannot be answered. */ }
    if(!body){o.session.sendUiResponse(e.id,{cancelled:true});this.emit({...identity,type:'notify',notifyType:'warning',message:'OMP sent a dialog that could not be displayed.'});return;}
    const timeout=integer(e.timeout);const q:UiQuestion={...identity,...body,id:e.id,createdAt:Date.now(),timeoutMs:timeout===undefined?undefined:Math.max(0,timeout)};
    const p:Pending={q};const login=o.login;
    if(q.method==='input' && login){
      const risk=q.placeholder==='yes' && q.title.endsWith('Type "yes" to accept the risk and continue');
      if(q.secret || !login.guard() || (!login.hasUrl && !risk)){o.session.sendUiResponse(q.id,{cancelled:true});return;}
      p.native=new vscode.CancellationTokenSource();
    }
    o.pending.set(q.id,p);
    // OMP owns timeout semantics (including recommended answers) and sends cancel. Expiring the UI
    // locally also closes a native prompt when the final frame is delayed; never invent a response.
    if(q.timeoutMs!==undefined && q.timeoutMs<=2_147_483_647)p.timer=setTimeout(()=>{if(this.origin(tabId,generation)===o && o.pending.get(q.id)===p)this.remove(o,p);},q.timeoutMs);
    if(p.native && q.method==='input' && login){
      const finish = (value?: string) => {
        if (this.origin(tabId, generation) !== o || o.pending.get(q.id) !== p) return;
        this.remove(o, p);
        if (vscode.workspace.isTrusted) o.session.sendUiResponse(q.id, value === undefined || !login.guard() ? {cancelled:true} : {value});
      };
      void Promise.resolve(vscode.window.showInputBox({title:'OMP sign in',prompt:q.title,placeHolder:q.placeholder,ignoreFocusOut:true,password:login.hasUrl},p.native.token)).then(finish,()=>finish());
    } else if(this.current(tabId,generation)===q)this.changed(tabId,generation);
  }
  async auth(tabId:string,generation:number,mode:'login'|'logout',stillActive:()=>boolean):Promise<void>{
    const o=this.origin(tabId,generation,true);if(!o)return;
    const live=()=>vscode.workspace.isTrusted && stillActive() && this.origin(tabId,generation)===o;
    if(!live()||o.login)return;
    try{
      const {providers}=await o.session.call<{providers:{id:string;name:string;available:boolean;authenticated:boolean}[]}>({type:'get_login_providers'});
      if(!live())return;const choices=providers.filter(p=>mode==='login'?p.available:p.authenticated).map(p=>({label:p.name,description:p.id,detail:p.authenticated?'Authenticated':undefined,id:p.id}));
      if(!choices.length){void vscode.window.showInformationMessage(mode==='login'?'No OAuth providers are available.':'No authenticated providers were reported by OMP.');return;}
      const pick=await vscode.window.showQuickPick(choices,{title:mode==='login'?'OMP: Sign in':'OMP: Sign out',placeHolder:'Select a provider'});
      if(!pick || !live() || o.login)return;const providerId=pick.id;
      if(mode==='login'){
        const login={guard:live,hasUrl:false};o.login=login;
        try{await o.session.call({type:'login',providerId},600_000);}finally{delete o.login;for(const p of o.pending.values())if(p.native)this.remove(o,p);}
        if(live())void vscode.window.showInformationMessage(`Signed in to ${pick.label}.`);return;
      }
      const {accounts}=await o.session.call<{accounts:{credentialId:number;label:string;detail:string;active:boolean;connection?:{disconnectLabel:string}}[]}>({type:'get_logout_accounts',providerId});
      if(!live())return;const rows=accounts.filter(a=>Number.isSafeInteger(a.credentialId)).map(account=>({label:account.label,description:account.active?'Active':undefined,detail:account.detail,account}));
      if(!rows.length){void vscode.window.showInformationMessage('OMP has no removable stored accounts for this provider.');return;}
      const selected=await vscode.window.showQuickPick(rows,{title:`OMP: Sign out of ${pick.label}`,placeHolder:'Select a stored account'});if(!selected||!live())return;
      const button='Sign out';const detail=selected.account.connection?`This also disconnects the account at the provider (${selected.account.connection.disconnectLabel}).`:'Remove this stored credential from OMP.';
      if(await vscode.window.showWarningMessage(`Sign out ${selected.label} from ${pick.label}?`,{modal:true,detail},button)!==button||!live())return;
      const result=await o.session.call<{remainingSource?:string;signOutError?:string}>({type:'logout',providerId,credentialId:selected.account.credentialId});
      if(!live())return;const remaining=result.remainingSource?` Still authenticated via ${result.remainingSource}.`:'';
      if(result.signOutError)void vscode.window.showWarningMessage(`Stored credential removed, but provider sign-out failed.${remaining}`);
      else void vscode.window.showInformationMessage(`Signed out ${selected.label}.${remaining}`);
    }catch(error){if(!live())return;const unsupported=/secret input|interactive prompts|terminal UI|MCP challenge/i.test(error instanceof Error?error.message:'');
      void vscode.window.showWarningMessage(unsupported?'This provider requires an external authentication challenge. Use the OMP terminal UI.':`OMP ${mode==='login'?'sign-in':'sign-out'} did not complete. Check the provider in the OMP terminal UI.`);
    }
  }
}
