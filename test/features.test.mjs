import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { outputFiles } = await build({ entryPoints: ["src/chat/chatViewProvider.ts"], bundle: true, external: ["vscode"], platform: "node", format: "cjs", write: false });
const load = new Function("require", "module", "exports", "__dirname", outputFiles[0].text);
const noop = () => ({ dispose() {} });

function host(messages = [], trusted = true, fullResult, initial = "ready", cwd = process.cwd(), allowed = []) {
  const events = {}, posts = [], mutations = [], opened = [], answers = [], status = { a: initial, b: initial };
  let current = "a", starts = 0, snapshots = 0;
  const uri = s => ({ fsPath: s, path: s, with: ({ path }) => uri(path), toString: () => s });
  const vscode = {
    Uri: { file: uri, parse: s => uri(s.startsWith("file://") ? fileURLToPath(s) : s), joinPath: (u, ...p) => uri(path.join(u.fsPath, ...p)) },
    workspace: { isTrusted: trusted, workspaceFolders: [{ uri: uri(cwd) }], openTextDocument: async ({content}) => ({content}), onDidChangeConfiguration: noop, getConfiguration: () => ({ get: (_k, d) => d }) },
    commands: { executeCommand: (_cmd, u) => opened.push(String(u)) },
    env: { openExternal: u => opened.push(String(u)) }, window: { showTextDocument: async doc => opened.push(doc.content), showInformationMessage: noop, showWarningMessage: noop },
  };
  const mod = { exports: {} };
  load(name => name === "vscode" ? vscode : require(name), mod, mod.exports, process.cwd());
  const session = (id, generation) => ({
    generation, getStatus: () => ({ state: status[id] }), getMessages: () => { snapshots++; return id === "a" ? messages : []; }, hasEarlierHistory: () => false,
    getToolResult: (id, toolId) => (id === "large" && toolId === "call" ? fullResult : undefined),
    getQueue: () => ({ steering: [], followUp: [], liveSteered: 0 }), getCommands: () => [],
    getApprovalMode: () => undefined, getModelLabel: () => "fixture", getThinkingLevel: () => undefined,
    isReasoningSupported: () => false, isAdvisorEnabled: () => undefined, getContextUsage: () => null, getAttachments: () => allowed,
    getWorkspaceCwdPath: () => cwd, getSessionId: () => id, send: async (text, mode) => mutations.push(mode ? [id, text, mode] : [id, text]),
    sendUiResponse: (requestId, value) => answers.push([id, requestId, value]),
    ensureStarted: async () => { starts++; status[id] = "ready"; },
  });
  const byId = { a: session("a", 1), b: session("b", 2) };
  const tabs = {
    active: () => byId[current], getActiveId: () => current, getSession: id => byId[id], getTabs: () => Object.keys(byId).map(id => ({ id, title: id })),
    ensureStarted: () => byId[current].ensureStarted(), onDidChange: cb => (events.change = cb, noop()), onWireEvent: cb => (events.wire = cb, noop()),
  };
  const provider = new mod.exports.ChatViewProvider(uri(process.cwd()), tabs, uri("/tmp"));
  const view = { visible: true, onDidDispose: noop, onDidChangeVisibility: cb => (events.visibility = cb, noop()),
    webview: { asWebviewUri: u => u, cspSource: "https://fixture.invalid", onDidReceiveMessage: cb => (events.receive = cb, noop()), postMessage: m => posts.push(m) } };
  provider.resolveWebviewView(view);
  return { events, posts, view, mutations, opened, answers, starts: () => starts, snapshots: () => snapshots,
    wire: (id, event) => events.wire({ tabId: id, session: byId[id], event }),
    active: id => { current = id; events.change({ tabId: id, change: { type: "reset" } }); } };
}

test("steady-state host traffic is independent of history; hide drops traffic and reveal resyncs once", async t => {
  const sizes = [];
  for (const prior of [16, 256]) {
    const history = Array.from({ length: prior }, (_, i) => ({ id: `old-${i}`, role: "user", createdAt: 1, parts: [{ kind: "text", text: `history-sentinel-${i}` }] }));
    const h = host(history);
    assert.equal(h.starts(), 0);
    await h.events.receive({ type: "ready" });
    assert.equal(h.starts(), 1);
    assert.ok(h.posts.at(-1).messages.length <= 80);
    const before = h.snapshots();
    h.posts.length = 0;
    const change = { type: "partDelta", id: "live", index: 0, kind: "text", delta: "abcdefgh" };
    for (let i = 0; i < 80; i++) h.events.change({ tabId: "a", change });
    assert.equal(h.snapshots(), before);
    assert.equal(h.posts.length, 80);
    assert.ok(h.posts.every(p => p.type === "partDelta" && p.tabId === "a" && p.generation === 1));
    const posted = JSON.stringify(h.posts);
    assert.ok(!posted.includes("history-sentinel"));
    sizes.push(Buffer.byteLength(posted));
    h.posts.length = 0;
    h.events.change({ tabId: "b", change });
    h.view.visible = false; h.events.visibility();
    for (let i = 0; i < 80; i++) h.events.change({ tabId: "a", change });
    assert.equal(h.posts.length, 0);
    h.view.visible = true; h.events.visibility();
    assert.deepEqual(h.posts.map(p => p.type), ["ready"]);
  }
  assert.equal(sizes[0], sizes[1]);
  t.diagnostic(`80 scoped delta posts, 16/256 prior turns: ${sizes.join("/")} serialized bytes; hidden transcript: 0 bytes`);
});

test("large collapsed results are bounded before the webview boundary", async t => {
  const body = "x".repeat(2 * 1024 * 1024);
  const h = host([{ id: "large", role: "assistant", createdAt: 1, parts: [{ kind: "tool", id: "call", name: "future-tool", status: "error", outputPreview: body }] }]);
  await h.events.receive({ type: "ready" });
  const snapshot = h.posts.at(-1);
  assert.ok(snapshot.messages[0].parts[0].outputPreview.length <= 2000);
  assert.equal(snapshot.messages[0].parts[0].status, "error");
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 8192);
  t.diagnostic(`2 MiB source tool output: ${Buffer.byteLength(JSON.stringify(snapshot))} bytes in initial IPC snapshot`);
});

test("the image payload crosses IPC only after opening its owning tool", async () => {
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nCoAAAAASUVORK5CYII=";
  const h = host([{ id: "large", role: "assistant", parts: [{ kind: "tool", id: "call", name: "image", status: "done", outputPreview: "image" }] }],
    true, { content: [{ type: "image", mimeType: "image/png", data }] });
  await h.events.receive({ type: "ready" });
  assert.ok(!JSON.stringify(h.posts).includes(data));
  await h.events.receive({ type: "openToolResult", tabId: "a", generation: 1, id: "large", toolId: "call" });
  assert.equal(h.posts.at(-1).src, `data:image/png;base64,${data}`);
  assert.equal(h.posts.at(-1).tabId, "a");
  h.active("b");
  h.posts.length = 0;
  await h.events.receive({ type: "openToolResult", tabId: "a", generation: 1, id: "large", toolId: "call" });
  assert.deepEqual(h.posts, []);
});

test("stale tab/generation cannot send prompts; unsafe URLs are never executed", async () => {
  const h = host();
  await h.events.receive({ type: "ready" });
  h.active("b");
  await h.events.receive({ type: "send", tabId: "a", generation: 1, text: "other tab" });
  await h.events.receive({ type: "send", tabId: "b", generation: 1, text: "other process" });
  await h.events.receive({ type: "send", tabId: "b", generation: 2, text: "intended" });
  assert.deepEqual(h.mutations, [["b", "intended"]]);
  for (const url of ["command:workbench.action.closeWindow", "javascript:alert(1)", "file:///etc/passwd", "https://name:password@example.org/"]) {
    await h.events.receive({ type: "openExternal", tabId: "b", generation: 2, url });
  }
  assert.deepEqual(h.opened, []);
});

test("restricted workspaces never start a backend from webview readiness", async () => {
  const h = host([], false);
  await h.events.receive({ type: "ready" });
  assert.equal(h.starts(), 0);
  assert.match(h.posts.at(-1).message, /trust/i);
});

test("a hidden first handshake neither starts OMP nor drops the reveal", async () => {
  const h = host([], true, undefined, "stopped");
  h.view.visible = false;
  await h.events.receive({ type: "ready" });
  assert.equal(h.starts(), 0);
  assert.deepEqual(h.posts, []);
  h.view.visible = true;
  h.events.visibility();
  assert.equal(h.starts(), 1);
  assert.deepEqual(h.posts.map(p => p.type), ["ready"]);
});

test("a pending extension approval cannot be answered by its previous tab binding or replayed", async () => {
  const h = host();
  await h.events.receive({ type: "ready" });
  h.wire("a", { type: "extension_ui_request", id: "approve", method: "confirm", title: "Approve tool?", message: "Read the fixture file?" });
  assert.equal(h.posts.at(-1).question.id, "approve");
  h.active("b");
  const answer = { type: "answerUiQuestion", tabId: "a", generation: 1, id: "approve", confirmed: false };
  await h.events.receive(answer);
  assert.deepEqual(h.answers, []);
  h.active("a");
  await h.events.receive(answer);
  await h.events.receive(answer);
  assert.deepEqual(h.answers, [["a", "approve", { confirmed: false }]]);
});

test("file links cannot escape a workspace through symlinks; explicitly attached files remain openable", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omp-vscode-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "workspace"), outside = path.join(dir, "outside.txt"), attached = path.join(dir, "attached.txt");
  await mkdir(root);
  await Promise.all([writeFile(path.join(root, "in.txt"), "in"), writeFile(outside, "outside"), writeFile(attached, "attached")]);
  await symlink(outside, path.join(root, "out-link"));
  const h = host([], true, undefined, "ready", root, [{id:"chosen",kind:"file",label:"attached",fsPath:attached}]);
  await h.events.receive({ type: "ready" });
  for (const url of ["out-link", "../outside.txt", "in.txt", attached]) await h.events.receive({type:"openExternal", url, tabId:"a", generation:1});
  assert.deepEqual(h.opened, [path.join(root, "in.txt"), attached]);
});

test("a hidden prompt failure is delivered once on the owning tab, without background IPC", async () => {
  const h = host();
  await h.events.receive({ type: "ready" });
  h.active("b");
  const count = h.posts.length;
  h.wire("a", {type:"notice",level:"error",message:"Model rejected this request"});
  assert.equal(h.posts.length, count);
  h.active("a");
  assert.equal(h.posts.at(-1).text, "Model rejected this request");
  assert.equal(h.posts.at(-1).tabId, "a");
  h.active("b"); h.active("a");
  assert.equal(h.posts.filter(p => p.type === "notice").length, 1);
});

test("opening full answer text respects hidden thinking, including an unfinished inline block", async () => {
  const h = host([{ id:"answer",role:"assistant",parts:[{kind:"thinking", text:"private part"},{kind:"text",text:"A<thought>private inline</thought>B<think>unfinished"}] }]);
  await h.events.receive({type:"ready"});
  await h.events.receive({type:"toggleThinkingVisibility",tabId:"a",generation:1});
  await h.events.receive({type:"openMessage",id:"answer",tabId:"a",generation:1});
  assert.deepEqual(h.opened, ["AB"]);
});
