import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const load = async path => {
  const out = await build({ entryPoints: [path], platform: 'node', format: 'cjs', bundle: true, write: false });
  const module = { exports: {} };
  Function('module', 'exports', 'require', out.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
};
const history = await load('src/omp/sessionHistory.ts');
const { preview } = await load('src/omp/toolPaths.ts');
const huge = 'x'.repeat(2 * 1024 * 1024);

test('nested tool output is bounded before serialization, not afterwards', () => {
  const raw = { content: [{ text: huge }], toJSON() { throw Error('serialized full output'); } };
  const text = preview(raw, 2000);
  assert.ok(text.includes('xxx'));
  assert.ok(text.length <= 2000);
});

test('structured tool images project MIME and decoded size without copying any source base64 into the preview',()=>{
  const output={content:[{type:'image',mimeType:'image/bmp',data:'U0VDUkVU'.repeat(1024)+'eA=='},{type:'text',text:'caption'}]};
  const text=preview(output,2000);
  assert.match(text,/image\/bmp/);assert.match(text,/6145 bytes/);assert.match(text,/caption/);
  assert.doesNotMatch(text,/U0VDUkVU/);
});

test('provider fallback and server-tool replay blocks are not published as answer prose',()=>{
  const [row]=history.chatMessagesFromOmp([{role:'assistant',content:[
    {type:'fallback',from:{sensitive:'replay'},to:{}},{type:'anthropicServerTool',block:{input:'private tool args'}},{type:'text',text:'User-facing answer'},
  ]}]);
  assert.deepEqual(row.parts,[{kind:'text',text:'User-facing answer'}]);
});

test('durable entries retain their identity and fold tool failure into its call', () => {
  const rows = Array.from({length:256}, (_,i) => ({id:`u${i}`,type:'message',message:{role:'user',content:`question ${i}`}}));
  rows.push({type:'message',id:'reply',message:{role:'assistant',content:[{type:'toolCall',id:'call',name:'read',arguments:{path:'abc.ts'}}]}},
    {type:'message',id:'result-entry',message:{role:'toolResult',toolCallId:'call',isError:true,content:[{type:'text',text:huge}]}});
  const messages = history.chatMessagesFromOmp(rows);
  assert.equal(messages.length,80);
  assert.equal(messages[0].id,'u177');
  const reply = messages.at(-1);
  assert.equal(reply.id,'reply');
  assert.equal(reply.parts[0].status,'error');
  assert.ok(reply.parts[0].outputPreview.length <= 2000);
  assert.equal(messages.at(-2).parts[0].text,'question 255');
});

test('snapshot bounds history, attachments and tool pages without mutating source', () => {
  const article = {id:'active',role:'assistant',streaming:true,parts:Array.from({length:256},(_,i)=>({kind:'tool',id:`c${i}`,name:'read',status:'running',outputPreview:huge})),attachments:[{id:'a',kind:'text',label:'File',content:huge}]};
  const rows = Array.from({length:256},(_,i)=>({id:`u${i}`,role:'user',parts:[{kind:'text',text:'history'}]}));
  const view = history.projectMessages([...rows,article]);
  assert.equal(view.length,81);
  const live = view.at(-1);
  assert.equal(live.parts.length,48);
  assert.equal(live.parts[0].id,'c208');
  assert.equal(live.parts[0].outputPreview.length <= 2000,true);
  const earlier = history.projectMessage(article,live.partOffset);
  assert.equal(earlier.parts.at(-1).id,'c207');
  assert.equal(earlier.partCount,256);
  assert.ok(JSON.stringify(live).length < 110000);
  assert.equal(article.parts[0].outputPreview,huge);
});

test('saved private shell result remains a local failed tool card, not a user prompt', () => {
  const [message] = history.chatMessagesFromOmp([{type:'message',id:'durable',message:{
    role:'bashExecution',command:'fixture command',output:huge,exitCode:2,excludeFromContext:true,cancelled:false,truncated:false,
  }}]);
  assert.equal(message?.role,'system');
  assert.equal(message.id,'durable');
  const tool=message.parts[0];
  assert.equal(tool.kind,'tool');assert.equal(tool.id,'durable:bash');assert.equal(tool.status,'error');
  assert.match(tool.inputPreview,/excluded from model context/i);assert.match(tool.inputPreview,/exit 2/i);
  const dto=history.projectMessage(message);
  assert.ok(dto.parts[0].outputPreview.length<=2000);
});

test('unfamiliar visible blocks get a bounded source preview, never image data or redacted reasoning',()=>{
  const [message]=history.chatMessagesFromOmp([{role:'assistant',content:[
    {type:'image',mimeType:'image/png',data:huge},
    {type:'redactedThinking',data:'private-signed-thought'},
    {type:'futureWidget',description:'sample',value:huge},
  ]}]);
  assert.equal(message.parts.length,3);
  assert.match(message.parts[0].text,/image\/png/i);
  assert.equal(message.parts[1].kind,'thinking');assert.doesNotMatch(message.parts[1].text,/private-signed/);
  assert.match(message.parts[2].text,/futureWidget/);assert.match(message.parts[2].text,/sample/);
  assert.ok(JSON.stringify(message).length < 2000);
});
