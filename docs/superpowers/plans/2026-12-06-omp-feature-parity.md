# OMP Feature Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable the user-facing workflows of released OMP in VS Code without replacing OMP's backend or sending the whole conversation through the webview on each update.

**Architecture:** A tab owns one lazily started OMP session. `OmpRpcClient` handles the wire, `SessionManager` projects confirmed session state, and the existing webview renders only the visible slice. Operator commands without a session RPC use the configured OMP CLI in the same workspace/profile, on request.

**Tech Stack:** TypeScript, Node streams/child processes, VS Code `^1.90.0`, esbuild targeting Node 18, the existing vanilla-JS/CSS webview, `node:test`. No web framework, new daemon or provider SDK.

**Spec:** [OMP in VS Code: feature parity without a second engine](../specs/2026-12-06-omp-feature-parity-design.md). The inventories there are the scope: 78 RPC commands, 93 builtin slash names, 61 CLI commands plus six aliases, and dynamic extensions/tools. Do not turn these counts into buttons.

## Global Constraints

- Pinned target: OMP `v19.4.7`, `b9b6b55799bc495990d761c4c5f9cd8043e12f9d`. Check the published stable release again before delivery. Test separately from the user's installed OMP; never silently update it.
- Preserve `gramphoang.oh-my-pi-chat-extend`, `ompChatExtend.*` contribution IDs and existing editor attachments. Only UI preferences and restore metadata belong in VS Code storage.
- TUI-only, version-disabled, external-prerequisite and unverified are distinct from implemented. The spec's two lists remain separate. Do not build its optional VS Code ideas as substitutes for missing parity.
- At most 80 historical message rows plus the active reply; at most 2,000 characters of collapsed tool preview. Zero hidden-view transcript posts; no historical turns in steady-state delta posts. Measure actual UI and transport separately.
- Require a trusted workspace for process launch and privileged workspace actions. Use the configured executable, explicit argv and originating tab/connection. No arbitrary webview RPC, command execution, secret logging, public uploads or global installation as test side effects.
- No git commit, push, installation into the user's VS Code, or changes to the user's OMP profile. Keep fixtures in temporary workspaces. At the join run checks on the changed paths and their callers, not unrelated suites.

## Review Focus

1. A response after timeout, a tab switch, or reused `ui_1` on another process must not settle the next request or answer somebody else's approval (tasks 1, 7).
2. A queued follow-up with the same text as a previous prompt must not be sent twice, disappear on a nonterminal `agent_end`, or be restored to the wrong draft (task 2).
3. A plugin called `tree`, a user-entered template, and a clicked unsupported `/tree` are three different inputs; none should silently take the wrong route (task 5).
4. A background tab, 2 MiB failed tool result or hidden thought must not flood IPC, leak into an accessible status label or destroy a partially typed form (tasks 3, 7, 10).
5. Private `!!` on an older OMP, an OAuth URL, and a share link's fragment are consequential data; missing capability or uncertain delivery must never cause an automatic fallback, publication or transcript disclosure (tasks 2, 6, 7).

---

## Ownership and order

`src/omp/rpcClient.ts` owns process/framing, not VS Code actions. `src/omp/sessionManager.ts` owns the tab's runtime projection; `src/omp/tabManager.ts` owns tab identity. `src/chat/chatViewProvider.ts` selects a host action; `media/chat.js` owns rendering, not operation authority. Keep `src/omp/types.ts` the shared message contract. Scripted protocol peers below are *test fixtures*, not an alternate backend.

Do tasks 1–3 in order. Task 4 supplies the CLI primitive needed by 5/6. The command, history, question, progress and voice workflows then share the provider: give each independent operation module one owner and integrate the provider/webview message switches in order. Never have two editors replace a shared `switch` or `HostToWebview` simultaneously. Run task 10 after the join.

### Task 1: Connect to the right binary and transport losslessly

**Files:** `src/omp/rpcClient.ts:24-249,375-400`, `src/omp/types.ts:235-267`, `src/extension.ts:47-75,229-250`; new `src/omp/rpcFrames.ts` only for the narrow decoding boundary; `test/rpc-client.test.mjs`.

**Interface:** Keep `OmpRpcClient.request(command: Record<string, unknown>, timeoutMs?: number): Promise<OmpRpcEvent>` for correlated replies. Add `call<T>(command: Record<string, unknown>, timeoutMs?: number): Promise<T>` for host-authored operations: return `data` only on success, throw an error carrying OMP's `code` and message on failure. `readyInfo` holds the *actual* handshake. Neither method is exposed directly to webview messages.

- [ ] Add an isolated scripted JSONL peer to the transport test: two requests of the same type, complete B before A; expire A, start C, then deliver A's late failure. C must receive its own success. Add valid chunked UTF-8 split inside a character, interrupted sequence, reordered index, declared limit exceeded and stdout still arriving after stdin EOF. Representative assertions:

  ```js
  const a = client.request({type:'get_state'}), b = client.request({type:'get_state'});
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first.data.sessionId, 'A');
  assert.equal(second.data.sessionId, 'B');
  ```

- [ ] Refuse to launch in an untrusted workspace. For the verified target launch `--mode rpc-ui` with explicitly chosen cwd/profile; record legacy `rpc` support separately. Negotiate protocol v2 immediately after wire `ready`, enable delta projection only when echoed, then expose session readiness. Use opaque string IDs; never resolve a known mismatched/expired ID by command name. Reject pending calls on close, handle pipe backpressure, close stdin and keep reading to EOF before a bounded forced termination. No invented `shutdown` RPC.
- [ ] Reuse the official decoder if its isolated entry can be bundled for Node 18 without the agent runtime; otherwise implement its **wire** contract alone: reject >advertised physical length, validate chunk ID/count/index/declared bytes, keep decoded byte buffers, join once, strict UTF-8, reject interrupted/incomplete sequences. The application must never see a partial event. Do not add the entire OMP runtime as a VSIX dependency. For admitted replies use the equivalent of:

  ```ts
  const response = await this.request(command, timeoutMs);
  if (response.success !== true) throw Object.assign(new Error(String(response.error)), {code: response.code});
  return response.data as T;
  ```

- [ ] Check `node --test test/rpc-client.test.mjs`. Independently smoke a real pinned `omp --mode rpc-ui` in an isolated workspace: wait for `ready`, exchange `negotiate_protocol`, `get_state`, and close stdin while draining stdout. Expect a correlated session ID and exit 0, no model request. Use the official release binary in a temporary/cache location, verify its release SHA-256, and set `HOME`, `PI_CODING_AGENT_DIR` with the default profile; start with an allowlisted environment without provider/broker credentials or inherited profile selectors.

### Task 2: Make OMP authoritative for session identity, queue and turn state

**Files:** `src/omp/sessionManager.ts:67-155,272-470,520-898,1141-1300`, `src/omp/tabManager.ts:65-125,221-305`, `src/omp/types.ts`, `src/chat/chatViewProvider.ts:188-248,299-310`, `src/extension.ts`; `test/session-state.test.mjs`.

**Interface:** `SessionManager.call<T>(command: Record<string, unknown>, timeoutMs?: number): Promise<T>` uses its own bound client, never the globally active tab. Expose a read-only queue projection `{steering:string[], followUp:string[], liveSteered:number}` from `get_state.queuedMessages`/`queue_update` and a per-connection generation that changes on restart.

- [ ] Exercise identical queued strings, adopted steering (`liveSteered:1`), prompt admission followed by failure, and nonterminal `agent_end` followed by `session_settled`. In the fixture, only one prompt request is sent per submit; settling triggers **no** resend. Exercise two new tabs without saved IDs, and a refused explicit resume, which must not start a blank replacement session.
- [ ] Start a fresh session without `--continue` when no exact saved ID exists. Pre-supply a per-tab UUID using the native explicit-ID facility where supported; persist the ID confirmed by OMP. Restore tab metadata before demand; share one pending start promise per session and keep live background work. Surface `session-model-restore`, held/unknown leases and explicit fork choices; no timer-based fallback or automatic model selection.
- [ ] Remove the extension delivery queue and turn-settle timer. Use native `prompt` streaming behavior, `steer`/`follow_up`, promotion/removal and the three abort variants according to the chosen action. Only editable pending strings are removable. Restore from the **acknowledged** abort/restore payload to the owning draft. Keep OMP's chosen steering/follow-up/interrupt modes, not fork-local substitutes. For private shell execution, enforce the advertised flag before sending any bytes:

  ```ts
  if (excludeFromContext && this.readyInfo?.supportsBashExcludeFromContext !== true) {
    throw new Error('This OMP cannot keep shell output out of model context.');
  }
  return this.call({type:'bash', command, excludeFromContext});
  ```

- [ ] Show running, waiting for background work, locally completed command, failed and settled separately. Let the server answer approvals (including `always-ask-cached`); don't turn unspecified mode into `yolo` or label unconfirmed settings as active. Preserve optional titles through OMP's native mechanism/adapter rather than another host model call. Remove eager model listing and title-state polling when push metadata exists.
- [ ] Check `node --test test/session-state.test.mjs test/rpc-client.test.mjs`; verify a real isolated pair of distinct `new_session` IDs and `get_session_lease` without touching user's sessions.

### Task 3: Send precise UI changes and bound rendering work

**Files:** `src/omp/sessionManager.ts:977-1139,1303-1388`, `src/omp/sessionHistory.ts:218-362`, `src/omp/tabManager.ts:221-239`, `src/omp/types.ts:128-176`, `src/chat/chatViewProvider.ts:53-57,99-125,457-482`, `media/chat.js`, `media/chat.css`, `test/webview-scenarios.test.mjs`, `test/renderer-budget.test.mjs`.

**Interface:** A `ready` snapshot is bounded and scoped by `tabId` and `generation`. Use typed updates: `messageStart` (id and role), `partDelta` (id, content index, kind, delta), `toolUpdate` (id, call ID, bounded preview/status), `messageEnd` (authoritative bounded projection), plus existing status/tabs/question updates. Only resync after binding/reveal/recovery. Keep one window of durable IDs and one current message per stream; a live message ID is not a durable entry ID.

- [ ] Record bytes/DOM mutations for equal streams after 16 and 256 prior turns. Stream two interleaved message IDs and a running tool which acquires an output body, then fails **before** turn completion. Use actual browser geometry for bottom-follow vs a scrolled reader; toggling visibility must not destroy the reader's selection or expose hidden thought text in status.
- [ ] Propagate the actual change from session → tabs → provider rather than rescanning all messages. Observe `onDidChangeVisibility`; while hidden, drain RPC but post no transcript data. Preserve pending dialogs and send one bounded snapshot on reveal. Batch visible mutations with a single pending `requestAnimationFrame`; avoid serializing an accumulating `message` on every text delta. Reconcile the final OMP `message_end` rather than comparing text lengths.
- [ ] Keep up to 80 historical articles plus the active reply, preserve anchors by ID on page/window movement, window a long single message's tool rows. Native `<details>` builds its output body on expansion, not in a hidden `<pre>`. Update the same card by call ID on new output/status; page or open large content in an editor. Truncate **before** `postMessage`; don't stringify a whole multi-MiB object to find a short preview. Keep existing safe text escaping and snippets. Core budget assertions:

  ```js
  assert.equal(hiddenTranscriptPosts.length, 0);
  assert.ok(mountedHistoryArticles <= 80);
  assert.ok(collapsedPreview.length <= 2000);
  assert.equal(steadyStatePosts.some(p => JSON.stringify(p).includes('old-history-sentinel')), false);
  ```

- [ ] Check `node --test test/webview-scenarios.test.mjs test/renderer-budget.test.mjs test/features.test.mjs`. Browser check: 2 MiB collapsed tool output, preserved opened state and scroll, disabled-thinking status text, narrow sidebar, and a hidden→visible round trip. Report node/byte counts as well as timing; mock DOM counts alone aren't proof of visual behavior.

### Task 4: On-demand CLI operator surface with an effect boundary

**Files:** new `src/omp/cliOperations.ts`; `src/chat/chatViewProvider.ts:1102-1296`, `src/extension.ts`, `package.json`, `test/cli-operations.test.mjs`.

**Interface:** `runOmpCli(executable: string, argv: readonly string[], cwd: string, signal?: AbortSignal): Promise<{stdout:string; stderr:string}>` is **host-only**, bounded and cancellable. The operator picker chooses an audited native operation and builds argv in the host; webview input never supplies an executable or raw argv. Session context supplies the profile/environment. Do not pass session-only launch flags into another command.

- [ ] Test a path with spaces and shell metacharacters as one literal argv element, a cancelled picker (zero process launches), nonzero exit, excess output, unknown operator name, and a publish operation that loses its response (no second process). Use a local helper executable which prints received argv for these transport tests; do not run an actual destructive command.
- [ ] Use Node `spawn`/`execFile` with `shell:false`, finite deadline, cancellation and explicit stdout limits per report. Example for leases, which are probes rather than locks:

  ```ts
  const {stdout} = await runOmpCli(executable, ['session', 'lease', '--json', '--', ...sessionIds], cwd);
  const report: unknown = JSON.parse(stdout); // accept only held/unknown arrays of strings
  ```

- [ ] Implement **OMP: Operator Actions** as a native Quick Pick grouped by the CLI inventory. For supported one-shot operations use the native command's subcommand, documented positional/flag fields, native file pickers, JSON where provided, or a labeled bounded text result. Include session transfers; config/profile/scoped settings; agents, plugins/marketplace, skills, SSH and tools; diagnostics, maintenance, workspace and reports; account usage and balances; collaboration/service operations. Each primary and alias maps to a precise route or a visible external-only reason. For rare commands use the same picker/input/preview flow, not a custom UI per verb. Display the actual effect and target before a state-changing action; publish, reset, install/update, remove, move, run, start service and reveal a capability link are **not discovery actions**. Never feed unknown CLI words to `omp launch`.
- [ ] Keep secrets, tokens, shell sessions, full-screen-only interfaces and externally hosted dashboards separate. Offer upstream instructions/explicitly launched terminal or browser when appropriate, labeled external. Do not read token values into a webview, implement a broker, scrape a TTY or auto-start a dashboard. Unsupported on an older binary means explain, not try alternate spellings.
- [ ] Check `node --test test/cli-operations.test.mjs`; on the isolated 19.4.7 binary exercise read-only settings/usage and `session lease --json -- <id>` with an empty test profile. Confirm there is no CLI discovery process on idle activation.

### Task 5: Live commands, real model controls and word prediction

**Files:** `src/omp/modelCatalog.ts`, `src/omp/sessionManager.ts`, `src/omp/types.ts`, `src/chat/chatViewProvider.ts:657-739,1297-1438`, `media/chat.js`, `test/command-routing.test.mjs`, `test/features.test.mjs`.

**Interface:** `AvailableCommand = {name:string;source:string;aliases?:string[];description?:string;input?:{hint?:string};subcommands?:{name:string;description?:string;usage?:string}[]}`. The catalog is scoped to the OMP connection and replaced by `available_commands_update`. Use `get_available_commands` for initialization/recovery, not polling.

- [ ] Use a fixture extension registering a command with the spelling of an otherwise TUI-only builtin. Assert selecting its advertised entry routes to that exact extension, disabling/removing it changes completion without restart, and an unavailable selected command never falls into a model prompt. Test a stale model picker result and prediction for a changed draft. Example wire interaction:

  ```js
  assert.deepEqual(sentForSelectedSkill, [{type:'prompt', message:'/skill:fixture argument with spaces'}]);
  assert.equal(sentForUnavailableUiAction.length, 0);
  ```

- [ ] Drop the hard-coded OMP catalog and duplicate alias logic. Native catalog entries take precedence; VS Code-local actions remain identifiable separately. Preserve intentional typed prompts and template expansion including whitespace. Commands intended for the native slash dispatcher use `prompt`, not `steer`/`follow_up`. Render `command_output` separately from model output; honor `agentInvoked:false`. Route sensitive command results privately in the host.
- [ ] Use `get_model_picker`'s rows/recent, roles and thinking choices; preserve provider + exact model ID. `get_available_models` is a native discovery alternative, not a CLI prefetch. Implement model/thinking cycling, native fast/slow selection, compaction settings/progress, auto retry/abort and warming; keep `/usage`, `/stats` and session stats distinct. Apply server state after acknowledgement and display server errors without changing an active value optimistically.
- [ ] Debounce optional `predict_word` for the focused draft only; cursor is UTF-16. Validate the tab, draft text and cursor before showing a suggestion. A genuine accept/reject sends `predict_word_feedback` with the original text/position/suggestion. No per-token timers or network/model list fetch on each keypress.
- [ ] Check `node --test test/command-routing.test.mjs test/features.test.mjs`; exercise fixture extension command output, an installed skill and `get_model_picker` on an isolated runtime. Inspect actual composer and Quick Pick, including no available model.

### Task 6: Session browser, history, branches, export and private share

**Files:** `src/omp/sessionCatalog.ts`, `src/omp/sessionHistory.ts`, `src/omp/sessionTranscript.ts`, `src/omp/tabManager.ts:305-413`, `src/chat/chatViewProvider.ts:798-1101`, `media/chat.js`, `test/history-actions.test.mjs`.

**Interface:** `getMessagesPage(cursor?: string, limit?: number): Promise<{messages:unknown[];nextCursor?:string;totalMessages:number}>` on `OmpRpcClient`. A browsing cursor belongs to one `(tab, connection, leaf)`; `get_entries`/`get_tree` supply durable entry IDs. `listOmpSessions` gets candidates from the native CLI in the chosen cwd rather than reconstructing OMP's on-disk layout.

- [ ] Test a tool result arriving on a different page from its call, two saved sessions with identical titles, a stale cursor after branching, restore busy during streaming, cancelled navigation, and a share output containing a distinctive secret fragment. Assert the secret is available only to the explicit copy/open action and absent from all transcript/log posts.
- [ ] Populate a native history picker from `omp __complete sessions` for the pinned release, or an explicit full ID; show OMP's actual recent text/selected tail preview via `omp read session://…`. Split on the first tab, don't guess chronology from a title. For structured history use forward cursors, bounded windows and explicit traversal/progress when seeking the end; no reverse-cursor construction, local `.jsonl` scans or indefinite busy retry. Preserve full-export and copy semantics via OMP's export or `omp render <id> --plain` on demand, not a formatted truncated view advertised as complete.
- [ ] Add open, clear-in-place, rename, handoff, labels, navigate-tree/summary cancellation, branch and fork from a durable entry. Present the active leaf; ignore non-conversation metadata for branch badges. A native tree is still not the TUI's cross-session grouping. Keep a captured origin session for async pickers; inactive-tab export/share targets that tab. For selected IDs use `switch_session`, not `resume`.
- [ ] Live share uses OMP's native `/share`; use `omp share <full-saved-id>` only for the saved-session path. Interpret `Share URL:`, optional gist and trimming notices; do not echo raw output. The native text handler can return a textual failure in `command_output`; successful command admission is not evidence of upload. Make Copy/Open explicit; show a safely redacted error if the expected result never arrives. Never publish a real conversation while verifying. Example bound preview:

  ```ts
  const uri = `session://${encodeURIComponent(id)}?turns=-3,-1&detail=brief&budget=4000`;
  const result = await runOmpCli(executable, ['read', uri], cwd);
  ```

- [ ] Check `node --test test/history-actions.test.mjs test/session-state.test.mjs`. Exercise real isolated `set_session_name`, `get_tree`, `get_entries`, forward paging and `export_html` to a temporary directory; verify the file contains the intended fixture conversation.

### Task 7: Questions, approvals, extension presentation and authentication

**Files:** `src/omp/types.ts:113-126,226-233`, `src/omp/sessionManager.ts`, `src/omp/tabManager.ts:419-428`, `src/chat/chatViewProvider.ts`, `media/chat.js`, `media/chat.css`; new `media/omp-form.js` for native DOM form controls; `test/extension-ui.test.mjs`.

**Interface:** Every pending interaction is keyed by tab ID, connection generation and upstream request ID. `answerUiQuestion` takes that identity and one of `value`, `confirmed`, `answers`, `data`, or `cancelled`; the host checks the identity, active request and allowed variant before responding. Use `set_ask_dialog` only once the separate rich-question renderer is available. `form` does not require that opt-in.

- [ ] Fixture: two connections both request `ui_1`; switch tabs mid-answer and cancel one. Assert only the intended connection gets a response. Send an HTML form with groups, Other, a disabled option, hidden default, number, multi-select and booldeck separately; native keyboard submits the expected data once. Try injected event/host-action attributes, remote images, hidden navigation and secret text; expect no execution, unexpected fetch, log entry or editor action.
- [ ] Build a new inert form from allowed elements using DOM APIs and text nodes. Never mount the incoming document, `action`, raw URLs or `data-action`. Preserve names/values/accessible labels and constraints; use native validation plus OMP validation on submit. Normalize checkbox arrays, scalar numbers, free-text Other and boolean deck cards per the tagged input contract. Separate ask questions use ordered `{id,selectedOptions,customInput?}` rows. Respect timeout/cancel from OMP; never supply synthetic consent. Example closed protocol replies:

  ```ts
  client.send({type:'extension_ui_response', id, data:{priority:2, platforms:['Linux','Windows']}});
  client.send({type:'extension_ui_response', id, cancelled:true}); // alternative, never both
  ```

- [ ] Implement select markers/details and secret/password input, editor draft, `notify`, keyed status/string widgets, native title, `set_editor_text`, `open_url` and cancellation. Bind drafts and status updates to their origin, preserve caret across streaming. Validate action IDs, local path scope and URI scheme again in the host. For OAuth present OMP's allowed URL/progress/non-secret input; logout selects a native credential ID. Surface unsupported secret/pre-URL or MCP challenges as external, never request provider keys in their place. Never pass form-supplied images/SVG/scripts through CSP unfiltered; accessible text/source is the fallback.
- [ ] Check `node --test test/extension-ui.test.mjs test/webview-scenarios.test.mjs`. Exercise a whole `form` request against an isolated OMP extension fixture and inspect native input, cancel, tab switch, focus restoration and workspace trust in the Development Host. Do not log in or log out a real account.

### Task 8: Subagents, todos, goals, side answers and tool results

**Files:** new `src/chat/sessionActions.ts`; `src/omp/sessionManager.ts`, `src/omp/types.ts`, `src/chat/chatViewProvider.ts`, `media/chat.js`, `media/chat.css`, `test/session-actions.test.mjs`.

**Interface:** The host captures a `SessionManager` reference before opening any picker and issues its `call<T>` on that reference. `sessionActions.ts` owns on-demand OMP action UI, not a shadow task/goal store. IPC includes bounded user-visible updates only.

- [ ] Test a roster with two same-named children/distinct IDs, an updated existing tool card without new parts, two `btw_delta` streams, and a goal mutation rejected while streaming. Assert steering/cancel targets the selected ID; failure doesn't change the goal; a side answer never becomes a main prompt implicitly.
- [ ] Implement roster/detail by `get_subagents`, `get_subagent_messages` (`fromByte`), subscription `off`/`progress`/`events` according to visible detail, and steer/cancel. Advisor commands/notes/cost events are OMP's. Release a detail subscription when the view closes; requesting the roster cannot start a child. Example:

  ```ts
  await session.call({type:'set_subagent_subscription', level:'progress'});
  await session.call({type:'steer_subagent', subagentId:selectedId, message:userText});
  ```

- [ ] Show goal state and budgets with actual `goal` operations; display/edit phased todos from native state/`set_todos`. Render BTW history, partials and final records by ID, cancellation and follow-ups; inject only on explicit choice. Use native forms or pickers, not a second scheduler. Render session notices including compaction/retry/warming, advisor, rules, queue, config and usage limits as bounded notices with their severity.
- [ ] Project tool text/images/files, nested dispatch metadata, file changes and spill references when provided; unknown tool names use the same bounded renderer. Make opening an artifact a user action bound to its originating session; do not guess paths from an ID. Host tool/URI registrations remain empty unless there is an actual scoped host-owned resource; no arbitrary execution endpoint. Record unsupported terminal presentations independently of successful underlying tool execution.
- [ ] Check `node --test test/session-actions.test.mjs test/renderer-budget.test.mjs`; exercise `get_subagents`, subscription round trip, `set_todos`, `goal get`, `get_btw_history` with real OMP without initiating a paid session.

### Task 9: Voice, dictation and resource cleanup

**Files:** `src/omp/sessionManager.ts`, `src/omp/types.ts`, `src/chat/chatViewProvider.ts`, `media/chat.js`, `media/chat.css`; `test/voice-dictation.test.mjs`.

**Interface:** Voice/dictation UI has one originating `(tab, generation, captureId)` for dictation or one live session per connection. The active draft and remote audio session are **not** the same mutable global.

- [ ] Test `dictation_end` arriving before the `dictation_stop` response, tab switching mid-capture, start/stop overlap, mute on a client-owned track, and a failed/closed WebRTC peer. Assert one insertion in the original draft, zero auto-sends, stopped tracks, and exactly one stop request on disconnect. Example interrupted-order assertions:

  ```js
  assert.equal(drafts.get(originTab), 'before dictated text');
  assert.equal(drafts.get(otherTab), 'untouched');
  assert.deepEqual(wire.filter(x => x.type==='prompt'), []);
  ```

- [ ] Start only from a visible user action stating where audio is captured: `live_start` uses the OMP host; `live_connect` uses a client WebRTC offer/answer with the upstream track/channel contract. Mute the local track as well as reporting mute for WebRTC. Show phase/transcript and coalesce levels only while visible. Stop/cleanup on disconnect, destruction, explicit stop or refusal; never silently switch to another machine's microphone.
- [ ] Track `dictation_state`, replacement transcript and exactly-once `dictation_end` by capture ID; stop server capture even when a start times out. Disabled STT, unavailable devices, missing credentials and CSP/browser restrictions surface their reason. No local speech model or provider client. Check `node --test test/voice-dictation.test.mjs`. Exercise disabled-STT refusal on the isolated binary; only enable actual hardware/service testing with explicit authorization.

### Task 10: Evidence, resource measurements and release reconciliation

**Files:** `README.md`, `TODO.md`, `CHANGELOG.md`, the linked spec's limits/opportunities if release behavior changes; test files from tasks 1–9. Keep only useful reproducible fixtures; do not ship profiles, recordings, full transcripts or benchmarks in the VSIX.

**Interface:** Each row has an upstream source, runtime version, exposed route or exact limit, and a verification result. `inventoried`, `implemented`, `verified`, `external` and `unverified due to prerequisite` are not interchangeable.

- [ ] Reconcile the release's `RpcCommand`, `cli-commands.ts`, slash registries and runtime catalog, including aliases and supported subactions. Account for every spec row: connection/queue (1–2), models/commands/retry (4–5), history/branches/export (6), forms/auth (7), goals/side questions/agents/shell and tool results (2/8), voice/dictation (9) and host capability/terminal boundaries (4/7/8). Inspect the newest tagged changes before calling it current. Test the newest binary in isolation and at least one older capability mismatch; don't represent a no-op as success.
- [ ] Capture actual bytes for steady-state visible and hidden updates, DOM article/body count, active/background process count and elapsed render time for the spec's 16/256-turn streams and 2 MiB result. Verify cancellation, scroll anchor, status privacy and one-resync behavior on reveal. The oldest-first paging limit is a wire constraint, not a rendering benchmark. Example resource predicate:

  ```js
  assert.equal(hiddenBytes, 0);
  assert.equal(historicalBytesResentDuringStream, 0);
  assert.ok(historyRows <= 80 && collapsedBodies === 0);
  ```

- [ ] Run `npm run compile`, `npm run build`, and the named affected `node --test` files including `test/features.test.mjs` and `test/webview-scenarios.test.mjs`. Use an isolated Extension Development Host (the `Run Extension` launch config) for a real new-tab/restore, command, form, tool-card and hide/reveal flow. For Chromium-only proof, serve production webview HTML/JS with a test message recorder; identify any host-only limit explicitly. Don't claim screenshots or service outcomes that weren't observed.
- [ ] Update stale README examples (`ompChatExtend.*`, live model switching, current OMP version), keep the native/external feature ledger and VS Code ideas distinct, and state exactly which optional integrations were actually exercised. One integration review concentrates on accidental side effects, memory/IPC growth and lost or duplicated user responses. No git or global install step.
