import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";

// Replace only the VS Code host and the pipe, and drive the actual managers.
const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  entryPoints: [new URL("../src/omp/tabManager.ts", import.meta.url).pathname],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["vscode", "./rpcClient", "./cliOperations"],
});
let probe = { held: [], unknown: [] };
const clients = [];
class Pipe extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.sent = [];
    this.readyInfo = {};
    clients.push(this);
  }
  async start() {
    if (this.options.resumeSessionId === "missing") throw Error("Session not found");
    this.isRunning = this.isReady = true;
    this.emit("ready");
  }
  async call(cmd) {
    this.sent.push(cmd);
    switch (cmd.type) {
      case "get_state":
        return {
          sessionId: this.options.resumeSessionId || this.options.freshSessionId,
          isSettled: true,
          queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
        };
      case "get_available_commands":
        return { commands: [{ name: "share", source: "builtin" }] };
      case "get_messages_page":
        return { messages: [], totalMessages: 0 };
      case "remove_queued_message":
        return { removed: true };
      case "abort_and_restore_queue":
        return { steering: [{ text: "withdrawn" }], followUp: [], truncated: true };
      case "prompt":
        if (cmd.message === "/share")
          this.wire({ type: "command_output", text: "Share URL: https://example.org/#secret" });
        return {};
      default:
        return {};
    }
  }
  async request(cmd) {
    return {
      id: "request:" + cmd.message,
      type: "response",
      command: cmd.type,
      success: true,
      data: await this.call(cmd),
    };
  }
  wire(event) {
    this.emit("event", event);
  }
  send(cmd) {
    this.sent.push(cmd);
  }
  async dispose() {
    this.isReady = this.isRunning = false;
    this.emit("exit", 0);
  }
}
const host = {
  Uri: { file: (fsPath) => ({ fsPath }) },
  EventEmitter: class {
    listeners = new Set();
    event = (fn) => (this.listeners.add(fn), { dispose: () => this.listeners.delete(fn) });
    fire(x) {
      for (const fn of this.listeners) fn(x);
    }
    dispose() {
      this.listeners.clear();
    }
  },
  workspace: { isTrusted: true, getConfiguration: () => ({ get: (_key, def) => def }) },
  window: {
    createOutputChannel: () => ({ appendLine() {} }),
    showWarningMessage: async () => undefined,
  },
};
const mod = { exports: {} };
new Function("require", "module", "exports", "__dirname", outputFiles[0].text)(
  (id) =>
    id === "vscode"
      ? host
      : id === "./rpcClient"
        ? { OmpRpcClient: Pipe }
        : id === "./cliOperations"
          ? {
              runOmpCli: async () => ({ stdout: JSON.stringify(probe) }),
              decodeSessionLease: (x) => x,
              captureCliScope: (_cwd, opts) => ({ profile: opts.profile, overlays: [] }),
            }
          : require(id),
  mod,
  mod.exports,
  ".",
);
const { TabManager } = mod.exports;
const makeTabs = () => new TabManager(() => "/test/workspace");

test("fresh tabs bind individual UUIDs, one concurrent launch, no failed resume fallback", async () => {
  const tabs = makeTabs(),
    one = tabs.active(),
    initial = clients.length;
  await Promise.all([one.ensureStarted(), one.ensureStarted()]);
  const id = tabs.createTab(true),
    two = tabs.getSession(id);
  await two.ensureStarted();
  assert.equal(clients.length - initial, 2);
  assert.match(one.getSessionId(), /^[0-9a-f-]{36}$/);
  assert.notEqual(one.getSessionId(), two.getSessionId());
  const missing = tabs.getSession(tabs.createTab(true, "missing"));
  await assert.rejects(missing.ensureStarted(), /not found/i);
  assert.equal(clients.length - initial, 3);
  assert.equal(missing.getSessionId(), "missing");
  await tabs.dispose();
});
test("native queue is display-only, adopted prefix is not editable, settlement never resubmits", async () => {
  const tabs = makeTabs(),
    s = tabs.active();
  await s.ensureStarted();
  const p = clients.at(-1);
  p.wire({ type: "agent_start" });
  await s.send("  same\n");
  await s.send("  same\n");
  p.wire({ type: "queue_update", steering: ["same", "same"], followUp: [], liveSteered: 1 });
  assert.deepEqual(s.getQueue(), { steering: ["same", "same"], followUp: [], liveSteered: 1 });
  assert.equal((await s.removeQueued("steering", 0, "same")).removed, false);
  assert.equal((await s.removeQueued("steering", 1, "different")).removed, false);
  assert.equal((await s.removeQueued("steering", 1, "same")).removed, true);
  p.wire({
    type: "queue_update",
    steering: ["same", "same"],
    followUp: ["again", "again"],
    liveSteered: 0,
  });
  assert.equal((await s.removeQueued("steering", 1, "same")).removed, false);
  assert.equal(await s.promoteQueued(1, "again"), false);
  p.wire({ type: "agent_end", isTerminal: false });
  assert.notEqual(s.getStatus().state, "ready");
  p.wire({ type: "session_settled" });
  assert.equal(s.getStatus().state, "ready");
  assert.deepEqual(
    p.sent.filter((x) => x.type === "prompt").map((x) => x.message),
    ["  same\n", "  same\n"],
  );
  assert.deepEqual(await s.abortAndRestoreQueue(), {
    steering: [{ text: "withdrawn" }],
    followUp: [],
    truncated: true,
  });
  p.wire({
    type: "prompt_result",
    agentInvoked: true,
    status: "error",
    sessionSettled: true,
    error: { message: "failed later" },
  });
  assert.equal(s.getStatus().detail, "failed later");
  assert.equal(s.getStatus().state, "ready");
  await tabs.dispose();
});
test("native private bash is never admitted without capability, raw slash spelling survives", async () => {
  const tabs = makeTabs(),
    s = tabs.active();
  await s.ensureStarted();
  const p = clients.at(-1);
  await assert.rejects(s.send("!! print secret"), /context/i);
  assert.ok(!p.sent.some((x) => x.type === "bash"));
  await assert.rejects(
    s.call({ type: "bash", command: "never send this", excludeFromContext: true }),
    /context/i,
  );
  p.wire({ type: "agent_start" });
  await s.send("/fixture  with  spaces\n");
  assert.equal(p.sent.at(-1).message, "/fixture  with  spaces\n");
  assert.equal(p.sent.at(-1).streamingBehavior, "followUp");
  p.wire({
    type: "prompt_result",
    id: "request:/fixture  with  spaces",
    agentInvoked: true,
    status: "completed",
    sessionSettled: true,
  });
  p.readyInfo.supportsBashExcludeFromContext = true;
  await s.send("!! echo hi");
  assert.deepEqual(p.sent.at(-1), { type: "bash", command: "echo hi", excludeFromContext: true });
  await tabs.dispose();
});
test("private share output is not observable even when late; background connection closes before unbinding", async () => {
  const tabs = makeTabs(),
    s = tabs.active(),
    id = tabs.getActiveId(),
    raw = [],
    changes = [];
  tabs.onWireEvent((x) => raw.push(x));
  tabs.onDidChange((x) => changes.push(x));
  await s.ensureStarted();
  const p = clients.at(-1);
  await assert.rejects(
    s.call({ type: "abort_and_prompt", message: "  /share:again" }),
    /confirm publication/,
  );
  assert.match(await s.runPrivateShare(), /secret/);
  p.wire({ type: "command_output", text: "Share URL: https://example.org/#late-secret" });
  tabs.createTab();
  await tabs.closeTab(id);
  assert.ok(raw.some((x) => x.tabId === id && x.event.type === "connection_closed"));
  assert.ok(!JSON.stringify(raw.map((x) => x.event)).includes("secret"));
  assert.ok(!JSON.stringify(changes).includes("secret"));
  await tabs.dispose();
});
test("interleaved live messages reconcile exact final content and tool errors before settling", async () => {
  const tabs = makeTabs(),
    s = tabs.active();
  await s.ensureStarted();
  const p = clients.at(-1),
    change = [];
  s.onDidChange((e) => change.push(e));
  for (const messageId of ["m1", "m2"])
    p.wire({ type: "message_start", messageId, message: { role: "assistant", content: [] } });
  for (const [messageId, delta] of [
    ["m1", "abc"],
    ["m2", "xyz"],
    ["m1", "d"],
  ])
    p.wire({
      type: "message_update",
      messageId,
      message: { role: "assistant" },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
    });
  p.wire({ type: "agent_start" });
  p.wire({ type: "prompt_result", status: "completed", agentInvoked: false, sessionSettled: true });
  assert.equal(s.getStatus().state, "busy");
  assert.deepEqual(
    s.getMessages().map((m) => m.parts[0].text),
    ["abcd", "xyz"],
  );
  p.wire({
    type: "message_end",
    messageId: "m1",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "xy" },
        { type: "toolCall", id: "t", name: "read", arguments: { path: "f" } },
      ],
    },
  });
  p.wire({
    type: "tool_execution_end",
    toolCallId: "t",
    toolName: "read",
    result: { content: [{ type: "text", text: "x".repeat(20000) }] },
    isError: true,
  });
  assert.equal(s.getMessages()[0].parts[0].text, "xy");
  const tool = change.filter((c) => c.type === "toolUpdate").at(-1);
  assert.equal(tool.id, "m1");
  assert.equal(tool.tool.status, "error");
  assert.ok(tool.tool.outputPreview.length <= 2000);
  assert.equal(s.getToolResult("m1", "t").content[0].text.length, 20000);
  assert.deepEqual(
    change.filter((c) => c.type === "partDelta").map((c) => c.delta),
    ["abc", "xyz", "d"],
  );
  await tabs.dispose();
});

test("ambiguous share admission cannot duplicate an upload or expose a late capability", async (t) => {
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const p = clients.at(-1),
    reports = [];
  s.onWireEvent((e) => reports.push(e));
  const fail = t.mock.method(p, "call", async () => {
    throw Error("upstream secret material");
  });
  await assert.rejects(s.runPrivateShare(), (e) => !e.message.includes("secret"));
  await assert.rejects(s.runPrivateShare(), /not available/);
  assert.equal(fail.mock.callCount(), 1);
  p.wire({ type: "command_output", text: "possible private secret result" });
  p.wire({ type: "command_output", text: "Share URL: https://example.org/#secret" });
  assert.ok(!JSON.stringify(reports).includes("secret"));
  fail.mock.restore();
  assert.match(await s.runPrivateShare(), /Share URL:/);
});

test("held or unknown saved leases require explicit fork; refusal opens no pipe", async (t) => {
  const tabs = makeTabs(),
    id = randomUUID();
  t.after(async () => {
    probe = { held: [], unknown: [] };
    await tabs.dispose();
  });
  for (const status of ["held", "unknown"]) {
    const tab = tabs.getSession(tabs.createTab(true, id));
    probe = { held: [], unknown: [], [status]: [id] };
    const count = clients.length;
    await assert.rejects(tab.ensureStarted(), /elsewhere|verified/);
    assert.equal(count, clients.length);
    assert.equal(tab.getSessionId(), id);
  }
  t.mock.method(host.window, "showWarningMessage", async () => "Fork session");
  const copy = tabs.active();
  await copy.ensureStarted();
  assert.notEqual(copy.getSessionId(), id);
  assert.equal(clients.at(-1).options.forkSessionId, id);
  assert.equal(clients.at(-1).options.resumeSessionId, undefined);
});

test("automatic native rename runs once only after a real settled exchange; no title polling", async () => {
  const tabs = makeTabs(),
    session = tabs.active();
  await session.ensureStarted();
  const p = clients.at(-1);
  p.wire({ type: "available_commands_update", commands: [{ name: "rename", source: "builtin" }] });
  p.wire({ type: "session_settled" });
  p.wire({ type: "message_end", messageId: "u", message: { role: "user", content: "explain" } });
  p.wire({
    type: "message_end",
    messageId: "a",
    message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
  });
  p.wire({ type: "agent_end", isTerminal: false });
  assert.ok(!p.sent.some((x) => x.message === "/rename"));
  p.wire({ type: "session_settled" });
  p.wire({ type: "session_settled" });
  assert.equal(p.sent.filter((x) => x.message === "/rename").length, 1);
  p.wire({ type: "session_info_update", sessionId: session.getSessionId(), title: "Native name" });
  assert.equal(tabs.getTabTitle(tabs.getActiveId()), "Native name");
  await tabs.dispose();
});

test("untrusted scope cannot start OMP and slot cwd is captured before first demand", async (t) => {
  let cwd = "/first";
  const tabs = new TabManager(() => cwd);
  t.after(() => tabs.dispose());
  cwd = "/other";
  const s = tabs.active(),
    count = clients.length;
  host.workspace.isTrusted = false;
  try {
    await assert.rejects(s.ensureStarted(), /trust/i);
    assert.equal(clients.length, count);
  } finally {
    host.workspace.isTrusted = true;
  }
  const starting = s.ensureStarted(),
    generation = s.generation;
  await starting;
  assert.equal(s.generation, generation);
  assert.equal(clients.at(-1).options.cwd, "/first");
});

test("saved session restores the newest 80 articles using only forward, bounded native pages", async (t) => {
  const tab = makeTabs();
  t.after(() => tab.dispose());
  const session = tab.getSession(tab.createTab(true, randomUUID()));
  const pages = [];
  const orig = Pipe.prototype.call;
  t.mock.method(Pipe.prototype, "call", async function (cmd) {
    if (cmd.type !== "get_messages_page") return orig.call(this, cmd);
    const start = cmd.cursor === undefined ? 0 : Number(cmd.cursor.slice(1));
    pages.push(start);
    assert.equal(cmd.limit, 80);
    const end = Math.min(start + 80, 161);
    return {
      totalMessages: 161,
      nextCursor: end < 161 ? "p" + end : undefined,
      messages: Array.from({ length: end - start }, (_, i) => ({
        role: "user",
        content: "turn " + (start + i),
      })),
    };
  });
  await session.ensureStarted();
  assert.deepEqual(pages, [0, 80, 160]);
  assert.deepEqual(
    session.getMessages().map((m) => m.parts[0].text),
    Array.from({ length: 80 }, (_, i) => "turn " + (81 + i)),
  );
  assert.equal(session.hasEarlierHistory(), true);
});

test("old leaf replies and cursor failures do not overwrite current live state", async (t) => {
  const tabs = makeTabs();
  t.after(() => tabs.dispose());
  const session = tabs.active();
  await session.ensureStarted();
  const orig = Pipe.prototype.call;
  let resolveOld;
  t.mock.method(Pipe.prototype, "call", async function (cmd) {
    if (cmd.type === "get_messages_page")
      throw Object.assign(new Error("expired page"), { code: "stale_cursor" });
    if (cmd.type === "predict_word")
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    return orig.call(this, cmd);
  });
  const events = [];
  session.onWireEvent((e) => events.push(e));
  const old = session.call({ type: "predict_word", text: "ab", cursor: 2 });
  const oldGeneration = session.generation,
    moving = session.reloadMessages();
  assert.notEqual(session.generation, oldGeneration);
  resolveOld({ suffix: "c" });
  await assert.rejects(old, /changed/);
  await moving;
  assert.ok(events.some((e) => e.type === "notice" && /history/i.test(e.message)));
  assert.ok(events.some((e) => e.type === "connection_closed"));
  assert.equal(session.getStatus().state, "ready");
});

// Opt-in dedicated child: the real binary can never inherit the test runner's HOME or credentials.
const binary = process.env.OMP_RPC_SMOKE_BINARY;
test("real OMP admits two exact native new_session UUIDs and reports lease ownership", {
  skip: !binary,
}, async (t) => {
  // Isolate the native daemon's delayed socket unlink from the other test roots.
  const cwd = await mkdtemp(join(tmpdir(), "omp-exact-session-")),
    home = join(cwd, "home"),
    agent = join(cwd, "agent");
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await Promise.all([mkdir(home), mkdir(agent)]);
  await writeFile(
    join(agent, "models.yml"),
    "providers:\n  local:\n    api: openai-completions\n    auth: none\n    baseUrl: http://127.0.0.1:1/v1\n    models:\n      - id: offline\n",
  );
  const bundle = join(cwd, "pipe.cjs");
  await build({
    entryPoints: [new URL("../src/omp/rpcClient.ts", import.meta.url).pathname],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: bundle,
  });
  const ids = [randomUUID(), randomUUID()];
  const initialIds = [randomUUID(), randomUUID()];
  const forkId = randomUUID();
  const script = `
 const {OmpRpcClient}=require(${JSON.stringify(bundle)});
 const ids=${JSON.stringify(ids)};
 const opts=${JSON.stringify({ ompPath: binary, cwd, workspaceTrusted: true, model: "local/offline", extraArgs: ["--offline", "--no-extensions", "--no-title", "--no-skills", "--no-rules", "--no-lsp", "--no-prewalk"] })};
 (async()=>{const fresh=${JSON.stringify(initialIds)}, initial=[];const clients=fresh.map(freshSessionId=>new OmpRpcClient({...opts,freshSessionId}));try {
   const sessions=await Promise.all(clients.map(async(c,i)=>{await c.start();const state=await c.getState();initial[i]={id:state.sessionId,file:state.sessionFile};await c.call({type:'new_session',sessionId:ids[i]});await c.call({type:'set_session_name',name:'Offline fixture '+i});return (await c.call({type:'get_state'})).sessionId;}));
   const leases=await clients[0].call({type:'get_session_lease',sessionIds:ids});
   const fork=new OmpRpcClient({...opts,forkSessionId:ids[0],freshSessionId:${JSON.stringify(forkId)}});
   try {await fork.start();console.log(JSON.stringify({initial,sessions,leases,forkId:(await fork.getState()).sessionId}));}finally{await fork.dispose();}
 } finally {await Promise.all(clients.map(c=>c.dispose()));}})().catch(e=>{console.error(e.message);process.exitCode=1;});`;
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], {
    env: {
      HOME: home,
      PI_CODING_AGENT_DIR: agent,
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      OMP_DAEMON_IDLE_EXIT_GRACE_MS: "100",
      CI: "1",
    },
    cwd,
    timeout: 40_000,
  });
  const result = JSON.parse(stdout);
  assert.deepEqual(
    result.initial.map((x) => x.id),
    initialIds,
  );
  assert.ok(result.initial.every((x) => typeof x.file === "string" && x.file.endsWith(".jsonl")));
  assert.deepEqual(result.sessions, ids);
  assert.deepEqual(result.leases.unknown, []);
  assert.deepEqual(result.leases.held.sort(), [...ids].sort());
  assert.equal(result.forkId, forkId);
});

test("history owns its launch scope; opaque slash results, moves and ambiguous switches cannot cross it", async (t) => {
  let profile = "first",
    dest = "/changed/cwd";
  t.mock.method(host.workspace, "getConfiguration", () => ({
    get: (k, d) => (k === "profile" ? profile : d),
  }));
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const pipe = clients.at(-1);
  profile = "second";
  assert.equal(s.getHistoryCliLaunch().scope.profile, "first");
  let unlock;
  const held = s.runHistoryEffect(
    () =>
      new Promise((r) => {
        unlock = r;
      }),
  );
  await assert.rejects(s.send("/cd elsewhere"), /history/i);
  await assert.rejects(s.call({ type: "abort_and_prompt", message: "new turn" }), /history/i);
  await assert.rejects(
    s.runHistoryEffect(() => s.runPrivateShare()),
    /pending/,
  );
  unlock();
  await held;
  await s.send("/skill:long  work", "steer");
  assert.equal(pipe.sent.at(-1).streamingBehavior, "steer");
  await assert.rejects(
    s.runHistoryEffect(() => s.runPrivateShare()),
    /pending/,
  );
  pipe.wire({
    type: "prompt_result",
    id: "someone-else",
    status: "completed",
    sessionSettled: true,
    agentInvoked: false,
  });
  await assert.rejects(
    s.runHistoryEffect(() => s.runPrivateShare()),
    /pending/,
  );
  pipe.wire({
    type: "prompt_result",
    id: "request:/skill:long  work",
    status: "completed",
    sessionSettled: true,
    agentInvoked: true,
  });
  const generation = s.generation,
    from = s.getWorkspaceCwdPath(),
    orig = pipe.call.bind(pipe);
  t.mock.method(pipe, "call", async (cmd) => {
    if (cmd.type === "switch_session") throw Error("Timed out waiting for switch_session response");
    if (cmd.message === "/cd elsewhere") {
      pipe.wire({
        type: "message_end",
        message: {
          role: "custom",
          customType: "session-move",
          details: { fromCwd: from, cwd: dest },
        },
      });
      return { agentInvoked: false };
    }
    return orig(cmd);
  });
  await s.send("/cd elsewhere");
  assert.ok(s.generation > generation);
  assert.equal(s.getHistoryCliLaunch().cwd, dest);
  assert.equal(s.getHistoryCliLaunch().scope.profile, "first");
  const moved = s.generation;
  await assert.rejects(
    s.runHistoryEffect(() => s.call({ type: "switch_session", sessionId: randomUUID() })),
    /Timed out/,
  );
  assert.ok(s.generation > moved);
  assert.equal(pipe.isReady, false);
});

test("explicit native follow-up owns only its acknowledged attachments and never starts an idle prompt", async (t) => {
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const pipe = clients.at(-1);
  s.addAttachment({ kind: "text", label: "selection", content: "attached text" });
  s.addAttachment({
    kind: "image",
    label: "clipboard",
    previewDataUrl: "data:image/png;base64,AQ==",
  });
  let finish, entered;
  const submitted = new Promise((r) => (entered = r));
  t.mock.method(pipe, "call", async (cmd) => {
    assert.equal(cmd.type, "follow_up");
    assert.match(cmd.message, /^  raw\n/);
    assert.match(cmd.message, /attached text/);
    assert.equal(cmd.images[0].data, "AQ==");
    entered();
    await new Promise((r) => (finish = r));
  });
  const admitting = s.enqueue("  raw\n");
  await submitted;
  s.addAttachment({ kind: "text", label: "next", content: "later" });
  finish();
  await admitting;
  assert.deepEqual(
    s.getAttachments().map((x) => x.label),
    ["next"],
  );
});

test("large tool bodies evict by bytes, hydrate only on explicit open, and preserve native shell metadata", async (t) => {
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const pipe = clients.at(-1),
    calls = [];
  t.mock.method(pipe, "call", async (cmd) => {
    calls.push(cmd);
    if (cmd.type === "bash")
      return {
        output: "ok",
        truncated: true,
        outputIncomplete: true,
        images: [{ type: "image", data: "AQ==" }],
      };
    return {
      messages: [{ role: "toolResult", toolCallId: "r0", content: "native journal sentinel" }],
    };
  });
  for (let i = 0; i < 12; i++) {
    pipe.wire({
      type: "message_end",
      messageId: "m" + i,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "r" + i, name: "read", arguments: {} }],
      },
    });
    pipe.wire({
      type: "tool_execution_end",
      toolCallId: "r" + i,
      result: { content: [{ type: "text", text: String(i).padEnd(2 * 1024 * 1024, "*") }] },
      toolName: "read",
    });
  }
  assert.equal(calls.length, 0);
  assert.equal(s.getToolResult("m11", "r11").content[0].text.length, 2 * 1024 * 1024);
  assert.equal(s.getToolResult("m0", "r1"), undefined);
  assert.equal((await s.getToolResult("m0", "r0")).content, "native journal sentinel");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, "get_messages_page");
  await s.send("! native");
  const shell = s.getMessages().at(-1);
  const body = await s.getToolResult(shell.id, shell.parts[0].id);
  assert.equal(body.outputIncomplete, true);
  assert.equal(body.images[0].data, "AQ==");
});

test("lazy native journal reopens its exact fresh UUID until materialized, then uses strict resume", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "omp-lazy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = join(root, "lazy.jsonl");
  const orig = Pipe.prototype.call;
  t.mock.method(Pipe.prototype, "call", async function (c) {
    const r = await orig.call(this, c);
    return c.type === "get_state" ? { ...r, sessionFile: journal, messageCount: 0 } : r;
  });
  let state;
  const store = {
    get: () => state,
    set: (s) => {
      state = s;
    },
  };
  let tabs = new TabManager(() => root, store);
  await tabs.ensureStarted();
  const id = tabs.active().getSessionId();
  await tabs.dispose();
  assert.equal(state.pendingFiles[0], journal);
  tabs = new TabManager(() => root, store);
  await tabs.ensureStarted();
  assert.equal(clients.at(-1).options.freshSessionId, id);
  assert.equal(clients.at(-1).options.resumeSessionId, undefined);
  await tabs.dispose();
  await writeFile(journal, "opaque durable marker; host never reads it");
  tabs = new TabManager(() => root, store);
  await tabs.ensureStarted();
  assert.equal(clients.at(-1).options.resumeSessionId, id);
  await tabs.dispose();
});

test("conflicting approval settings never display an unconfirmed always-ask policy", async (t) => {
  t.mock.method(host.workspace, "getConfiguration", () => ({
    get: (k, d) => (k === "autoApprove" ? true : k === "approvalMode" ? "always-ask" : d),
  }));
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  const n = clients.length;
  await assert.rejects(s.ensureStarted(), /conflicting approval/i);
  assert.equal(s.getApprovalMode(), undefined);
  assert.equal(clients.length, n);
});

test("selected native command with a sole attachment preserves extension dispatch instead of prompting a model", async (t) => {
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const pipe = clients.at(-1);
  const cmd = { name: "domain-cmd", source: "extension" };
  pipe.wire({ type: "available_commands_update", commands: [cmd] });
  s.addAttachment({ kind: "text", label: "selection", content: "payload" });
  await s.send("/domain-cmd", "followUp", cmd);
  assert.match(pipe.sent.at(-1).message, /^\/domain-cmd /);
  assert.match(pipe.sent.at(-1).message, /payload/);
  assert.deepEqual(s.getAttachments(), []);
});

test("a spontaneous native session change invalidates the old transcript, tools and pending UI origin", async (t) => {
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const pipe = clients.at(-1),
    generation = s.generation,
    events = [];
  s.onWireEvent((e) => events.push(e.type));
  pipe.wire({
    type: "message_end",
    messageId: "old",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "old-call", name: "read", arguments: {} }],
    },
  });
  pipe.wire({ type: "tool_execution_end", toolCallId: "old-call", result: { content: "old" } });
  s.addAttachment({ kind: "text", label: "must not move", content: "private draft" });
  const next = randomUUID(),
    orig = pipe.call.bind(pipe);
  t.mock.method(pipe, "call", async (cmd) =>
    cmd.type === "get_state"
      ? { sessionId: next, isSettled: true }
      : cmd.type === "get_messages_page"
        ? { messages: [{ role: "user", content: "new leaf" }], totalMessages: 1 }
        : orig(cmd),
  );
  await s.refreshSessionState();
  assert.equal(s.getSessionId(), next);
  assert.ok(s.generation > generation);
  assert.ok(events.includes("connection_closed"));
  assert.deepEqual(
    s.getMessages().map((m) => m.parts[0].text),
    ["new leaf"],
  );
  assert.equal(s.getToolResult("old", "old-call"), undefined);
  assert.deepEqual(s.getAttachments(), []);
});

test("continue shortcuts resume without prompting, but never consume attached or explicitly queued text", async (t) => {
  const tabs = makeTabs(),
    s = tabs.active();
  t.after(() => tabs.dispose());
  await s.ensureStarted();
  const pipe = clients.at(-1);
  // An older pipe omits the advertised array. A running turn still accepts native resume.
  await s.send(".");
  assert.deepEqual(pipe.sent.at(-1), { type: "resume" });
  pipe.wire({ type: "agent_start" });
  await s.send("c");
  assert.deepEqual(pipe.sent.at(-1), { type: "resume" });
  const call = pipe.call.bind(pipe);
  let shortcuts = ["."];
  t.mock.method(pipe, "call", async (cmd) => {
    const result = await call(cmd);
    return cmd.type === "get_state" ? { ...result, continueShortcuts: shortcuts } : result;
  });
  await s.refreshSessionState();
  await s.send(".", "steer");
  assert.deepEqual(pipe.sent.at(-1), { type: "resume" });
  for (const text of ["c", " .\n"]) {
    await s.send(text);
    assert.deepEqual(pipe.sent.at(-1), {
      type: "prompt",
      message: text,
      streamingBehavior: "followUp",
    });
  }
  await s.send(".", "followUp");
  assert.deepEqual(pipe.sent.at(-1), {
    type: "prompt",
    message: ".",
    streamingBehavior: "followUp",
  });
  await s.enqueue(".");
  assert.deepEqual(pipe.sent.at(-1), { type: "follow_up", message: "." });
  s.addAttachment({
    kind: "image",
    label: "clipboard",
    previewDataUrl: "data:image/png;base64,AQ==",
  });
  await s.send(".");
  assert.equal(pipe.sent.at(-1).type, "prompt");
  assert.equal(pipe.sent.at(-1).images[0].data, "AQ==");
  shortcuts = [];
  await s.refreshSessionState();
  await s.send(".");
  assert.deepEqual(pipe.sent.at(-1), {
    type: "prompt",
    message: ".",
    streamingBehavior: "followUp",
  });
  await s.send("c");
  assert.deepEqual(pipe.sent.at(-1), {
    type: "prompt",
    message: "c",
    streamingBehavior: "followUp",
  });
});
