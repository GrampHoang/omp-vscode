import * as path from "path";
import * as vscode from "vscode";
import { decodeSessionLease, renderOmpToFile, runOmpCli } from "../omp/cliOperations";
import { isFullSessionId, listOmpSessions, withVerifiedSessionSnapshot, type OmpHistorySession } from "../omp/sessionCatalog";
import { renderSessionPlainText, suggestExportFileName } from "../omp/sessionTranscript";
import type { SessionManager } from "../omp/sessionManager";
import type { TabManager } from "../omp/tabManager";
import { preview } from "../omp/toolPaths";

export type HistoryAction = "menu" | "saved" | "pages" | "entries" | "tree" | "branch" | "fork" | "clear" | "newSession" | "rename" | "handoff" | "exportHtml" | "view" | "export" | "copy" | "share" | "abortSummary";
type Choice = vscode.QuickPickItem & { key: string };
const choice = (key: string, label: string, description?: string): Choice => ({ key, label, description });
const pageSize = 40;
const changed = "The original session changed. Reopen history for that session.";
const activeSummaries = new WeakMap<SessionManager, {generation:number; id?:string; abortRequested:boolean}>();
const sharingIds = new Set<string>();
class HistoryNotice extends Error {}
function refuse(message: string): never { throw new HistoryNotice(message); }

// OMP's parseSlashCommand splits on the earliest whitespace or colon; /share ignores args.
export function isShareCommand(text: string): boolean { return /^\/share(?:$|[\s:])/.test(text.trimStart()); }

interface Message { role?: string; content?: unknown; toolCallId?: string; toolName?: string; customType?: string; attribution?: string; code?: string; command?: string; output?: string; summary?: string; files?: unknown }
interface Entry { id: string; type: string; message?: Message; content?: unknown; customType?: string; attribution?: string }
interface TreeNode { entry: Entry; label?: string; children: TreeNode[] }
interface EntryRow { entry: Entry; label?: string; branches?: number; after?: string }
interface Page { messages: Message[]; nextCursor?: string; totalMessages: number }
interface Mutation { cancelled?: boolean; aborted?: boolean; editorText?: string; text?: string }

function bodyText(content: unknown, max: number): string {
  if (Array.isArray(content) && content[0]?.type === "text") return preview(content[0].text, max) ?? "";
  return preview(content, max) ?? "";
}
function messageLabel(m: Message): string { return [m.role, m.toolName, m.toolCallId].filter(Boolean).join(" · ") || "Message"; }
function messageBody(m: Message, max: number): string {
  if (m.role === "bashExecution" || m.role === "pythonExecution") {
    const command = preview(m.command ?? m.code, Math.floor(max / 2)) ?? "";
    return command + "\n" + (preview(m.output, max - command.length - 1) ?? "");
  }
  return m.content !== undefined ? (max <= 240 ? bodyText(m.content, max) : preview(m.content,max) ?? "")
    : preview(m.summary ?? m.files ?? m, max) ?? "";
}
function isUserRequest(entry: Entry): boolean {
  if (entry.message?.role === "user") return true;
  const m = entry.type === "custom_message" ? entry : entry.message;
  return m?.attribution === "user" && (m.customType === "skill-prompt" || m.customType === "collab-prompt");
}
// Collapse journal-only nodes when counting conversational children. A sibling label,
// model change or other bookkeeping entry doesn't create a conversation branch.
function conversationRows(tree: TreeNode[], leafId: string | null): EntryRow[] {
  const rows: EntryRow[] = [];
  const stack: { node: TreeNode; parent?: EntryRow }[] = [];
  for (let i = tree.length - 1; i >= 0; i--) stack.push({ node: tree[i] });
  while (stack.length) {
    const frame = stack.pop()!;
    const { entry, label, children } = frame.node;
    let parent = frame.parent;
    if (entry.type === "message" || isUserRequest(entry)) {
      if (parent) parent.branches = (parent.branches ?? 0) + 1;
      parent = { entry, label, after: parent?.entry.id };
      rows.push(parent);
    } else if (entry.id === leafId) {
      rows.push({entry, label, after: parent?.entry.id});
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], parent });
  }
  return rows;
}

/** Capture *before* showing a tab/menu picker. None of the callbacks dispatch through active(). */
export function captureHistory(tabs: TabManager, tabId: string, prefill?: (text: string) => void): {run(action: HistoryAction, argument?: string): Promise<void>} | undefined {
  const session = tabs.getSession(tabId);
  return session && new HistoryActions(tabs, session, tabId, prefill);
}

class HistoryActions {
  private generation: number;
  private id: string | undefined;
  private readonly cwd: string;
  private readonly launch?: ReturnType<SessionManager["getHistoryCliLaunch"]>;
  constructor(private readonly tabs: TabManager, private readonly session: SessionManager, private readonly tabId: string, private readonly prefill?: (text: string) => void) {
    this.generation = session.generation;
    this.id = this.identity();
    // Bad profile flags must not break unrelated menus, or silently fall back to
    // another executable. Only native CLI actions require this captured launch.
    try { this.launch = session.getHistoryCliLaunch(); } catch { /* fail closed in scope() */ }
    this.cwd = this.launch?.cwd ?? session.getWorkspaceCwdPath();
  }
  private get exe(): string { return this.launch?.executable ?? refuse("The captured OMP executable or profile is unavailable."); }
  private identity() { return this.session.getSessionId() || this.tabs.getSessionIdForTab(this.tabId); }
  private scope() {
    this.check();
    return this.launch?.scope ?? refuse("The captured OMP executable or profile is unavailable.");
  }
  private check(identity = true) {
    if (!vscode.workspace.isTrusted) refuse("OMP history requires a trusted workspace.");
    if (this.tabs.getSession(this.tabId) !== this.session || this.session.generation !== this.generation || (identity && this.identity() !== this.id)) refuse(changed);
  }
  private effect<T>(work: () => Promise<T>): Promise<T> {
    return this.session.runHistoryEffect(() => {
      this.check();
      return work();
    });
  }
  private idle() {
    this.check();
    if (this.session.getStatus().state === "busy") refuse("OMP is busy. Wait for the current work to settle and try again.");
  }
  private async connect() {
    this.check();
    const state = this.session.getStatus().state;
    if (state === "ready" || state === "busy") return;
    const starting = this.session.ensureStarted();
    this.generation = this.session.generation; // ensureStarted reserves the new generation synchronously
    await starting;
    this.check(false);
    if (this.id && this.id !== this.identity()) refuse(changed);
    this.id = this.identity();
  }
  private async pick(title: string, items: Choice[]) {
    this.check();
    const result = await vscode.window.showQuickPick(items, {title, matchOnDescription:true, matchOnDetail:true});
    this.check();
    return result?.key;
  }
  private async confirm(message: string, yes: string) {
    this.check();
    const reply = await vscode.window.showWarningMessage(message, {modal:true}, yes);
    this.check();
    return reply === yes;
  }
  private async input(title: string, value?: string) {
    this.check();
    const result = await vscode.window.showInputBox({title,value});
    this.check();
    return result?.trim();
  }
  private async showText(text: string) {
    this.check();
    const doc = await vscode.workspace.openTextDocument({content:text,language:"plaintext"});
    this.check();
    await vscode.window.showTextDocument(doc, {preview:false});
  }
  async run(action: HistoryAction, argument?: string): Promise<void> {
    try {
      this.check();
      if (action === "menu") {
        const actions: [HistoryAction,string][] = [
          ["saved","Open a saved session…"], ["pages","Browse message pages…"], ["tree","Browse conversation tree…"],
          ["entries","Browse journal entries…"], ["branch","Branch from a user request…"], ["fork","Fork the current session…"],
          ["rename","Rename session…"], ["clear","Clear context (keep this session)…"],
          ["newSession","Start a new session in this tab…"], ["handoff","Handoff…"],
          ["view","View native plain transcript"], ["copy","Copy native plain transcript"], ["export","Export plain transcript…"],
          ["exportHtml","Export native HTML…"], ["share","Share live session…"],
        ];
        if (activeSummaries.has(this.session)) actions.unshift(["abortSummary","Request abort of the running branch summary"]);
        const key = await this.pick("OMP session history",actions.map(([k,v])=>choice(k,v)));
        if (key) await this.run(key as HistoryAction);
        return;
      }
      if (action === "abortSummary") {
        const pending = activeSummaries.get(this.session);
        if (!pending || pending.generation !== this.generation || pending.id !== this.id) refuse("No branch summary is outstanding in this session.");
        if (pending.abortRequested) refuse("An abort was already requested. Waiting for OMP’s final navigation result.");
        pending.abortRequested = true;
        await this.session.call({type:"abort_branch_summary"});
        void vscode.window.showInformationMessage("Abort requested. Only OMP’s final navigation result confirms whether the summary stopped.");
        return;
      }
      if (action === "saved") { await this.saved(argument); return; }
      if (action === "view" || action === "export" || action === "copy") {
        if (!this.id) refuse("No saved OMP session to render.");
        await this.plain(this.id, action, this.tabs.getTabTitle(this.tabId)); return;
      }
      if (action === "share" && !this.id) refuse("No live OMP session to share.");
      await this.connect();
      if (action === "share") { await this.share(); return; }
      if (action === "pages") { await this.pages(); return; }
      if (action === "fork" && !argument?.trim()) {
        this.idle();
        if (await this.confirm("Fork the current session and continue in its independent copy?", "Fork session")) await this.mutate({type:"fork"});
        return;
      }
      if (action === "fork" && /^(pane|window|tab)$/i.test(argument?.trim() ?? "")) refuse("Multiplexer placement requires OMP in a terminal. No fork was created.");
      if (action === "tree" || action === "entries" || action === "branch" || action === "fork") {
        await this.entries(action, argument?.trim());
        return;
      }
      if (action === "exportHtml") {
        const dest = await this.destination("html", this.tabs.getTabTitle(this.tabId), this.id);
        if (!dest) return;
        const remoteFile = dest.scheme === "vscode-remote" && vscode.workspace.workspaceFolders?.some(
          folder => folder.uri.scheme === dest.scheme && folder.uri.authority === dest.authority,
        );
        if (dest.scheme !== "file" && !remoteFile) refuse("Choose a file on the same host as this OMP session.");
        await this.effect(() => this.session.call({type:"export_html", outputPath:dest.fsPath}));
        this.check();
        const next = await vscode.window.showInformationMessage(`Exported ${path.basename(dest.fsPath)}.`,
          ...(remoteFile ? ["Open in Editor"] : ["Open in Browser","Reveal File"]));
        this.check();
        if (next === "Open in Browser") await vscode.env.openExternal(dest);
        else if (next === "Reveal File") await vscode.commands.executeCommand("revealFileInOS", dest);
        else if (next === "Open in Editor") await vscode.window.showTextDocument(dest);
        return;
      }
      this.idle();
      if (action === "rename") {
        const name = argument?.trim() || await this.input("Rename OMP session",this.tabs.getTabTitle(this.tabId));
        if (!name) return;
        await this.effect(async () => {
          await this.session.call({type:"set_session_name",name}); this.check();
          this.tabs.renameTab(this.tabId,name); await this.session.refreshSessionState();
        });
      } else if (action === "clear") {
        if (await this.confirm("Drop the current model context and queued input? The session ID and saved journal are kept.", "Clear context")) {
          await this.mutate({type:"clear_context"});
        }
      } else if (action === "newSession") {
        if (await this.confirm("Start a fresh session in this tab? The current saved session remains in history.","Start fresh")) await this.mutate({type:"new_session"});
      } else if (action === "handoff") {
        const instructions = argument ?? await this.input("Handoff instructions (optional; Escape to cancel)");
        if (instructions !== undefined && await this.confirm("Ask OMP to compact this session for handoff? This may use your model.","Handoff")) await this.mutate({type:"handoff",customInstructions:instructions || undefined});
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      const message = err instanceof HistoryNotice ? err.message : code === "stale_cursor" ? changed
        : code === "session_busy" ? "OMP is busy. Wait until it settles before browsing history."
        : err instanceof Error && /^Timed out waiting for/.test(err.message) ? "OMP did not confirm the outcome. Reconnect to verify the session before continuing; no retry was made."
        : "OMP could not complete this history action. No automatic retry was made.";
      void vscode.window.showWarningMessage(message);
    }
  }
  private async destination(ext: "html"|"txt", title?: string, id?: string) {
    this.check();
    const name = suggestExportFileName(title,id).replace(/\.txt$/,`.${ext}`);
    const dest = await vscode.window.showSaveDialog({title:"Export OMP session",defaultUri:vscode.Uri.file(path.join(this.cwd,name)),filters:ext === "html" ? {HTML:["html"]} : {"Plain text":["txt"]}});
    this.check(); return dest;
  }
  private async plain(id: string, action: "view"|"copy"|"export", title?: string) {
    const dest = action === "export" ? await this.destination("txt", title, id) : undefined;
    if (action === "export" && !dest) return;
    if (dest) {
      const local = dest.scheme === "file" || (dest.scheme === "vscode-remote" &&
        vscode.workspace.workspaceFolders?.some(f => f.uri.scheme === dest.scheme && f.uri.authority === dest.authority));
      if (!local) refuse("Choose a destination on the extension host to stream the complete transcript.");
      await this.effect(() => renderOmpToFile(this.exe, id, this.cwd, dest.fsPath, this.scope()));
      vscode.window.setStatusBarMessage("OMP transcript exported",2500);
      return;
    }
    const text = await this.effect(async () => {
      try { return await renderSessionPlainText(this.exe, this.cwd, id, this.scope()); }
      catch (err) {
        if (err instanceof Error && /byte report limit/.test(err.message)) refuse("This transcript is too large for an editor preview or clipboard. Choose Export plain transcript to save the complete file.");
        throw err;
      }
    });
    this.check();
    if (action === "view") { await this.showText(text); return; }
    await vscode.env.clipboard.writeText(text);
    vscode.window.setStatusBarMessage("OMP transcript copied",2500);
  }
  private async saved(direct?: string) {
    const directId = direct?.trim();
    let id = directId;
    let title: string | undefined;
    if (!id) {
      let sessions: OmpHistorySession[] = [];
      let unavailable = false;
      try { sessions = await listOmpSessions(this.exe, this.cwd, this.scope()); } catch { unavailable = true; }
      const pick = await this.pick(unavailable ? "Session list unavailable — enter a full ID" : "Saved OMP sessions",[
        choice("fresh","Start a fresh chat tab"),choice("id","Enter full session ID…"),choice("recent","Read OMP’s recent sessions"),
        ...sessions.map(s=>choice(s.id,s.title,s.id)),
      ]);
      if (!pick) return;
      if (pick === "fresh") { await this.tabs.newChat(this.cwd); return; }
      if (pick === "recent") { const {stdout} = await runOmpCli(this.exe, ["read","session://"], this.cwd, undefined, this.scope()); await this.showText(stdout); return; }
      if (pick === "id") { id = await this.input("Full OMP session ID"); if (!id) return; }
      else { id = pick; title = sessions.find(s=>s.id===id)?.title; }
    }
    if (!isFullSessionId(id)) refuse("Enter the complete lowercase OMP session UUID, not a path or prefix.");
    if (!directId) {
      for (;;) {
        const pick = await this.pick(title || id,[choice("open","Open selected session",id),choice("preview","Preview recent turns"),choice("view","View native plain transcript"),choice("copy","Copy native plain transcript"),choice("export","Export plain transcript…"),choice("share","Share this saved session…")]);
        if (!pick) return;
        if (pick === "open") break;
        if (pick === "preview") {
          const uri = `session://${encodeURIComponent(id)}?turns=-3,-1&detail=brief&budget=4000`;
          const {stdout} = await runOmpCli(this.exe, ["read",uri], this.cwd, undefined, this.scope());
          await this.showText(stdout);
          continue;
        }
        if (pick === "share") { await this.share(id); return; }
        if (pick === "view" || pick === "export" || pick === "copy") { await this.plain(id,pick,title); return; }
      }
    }
    const existing = this.tabs.findTabIdBySessionId(id);
    if (existing) { await this.tabs.switchTab(existing); return; }
    await this.connect(); this.idle();
    if (!await this.confirm("Switch this tab to the selected saved session?", "Switch session")) return;
    this.idle();
    const lease = decodeSessionLease(await this.session.call({type:"get_session_lease", sessionIds:[id]}));
    this.idle();
    if (lease.held.includes(id) || lease.unknown.includes(id)) {
      if (await this.confirm("The selected session is held or its lease is unknown. Open an independent fork instead?", "Open fork")) {
        await this.effect(() => this.tabs.forkHistorySession(id, title, this.cwd));
      }
      return;
    }
    await this.mutate({type:"switch_session",sessionId:id});
  }
  private async share(savedId?: string) {
    const id = savedId ?? this.id;
    if (!id) refuse("No live OMP session to share.");
    if (!savedId) this.idle();
    if (sharingIds.has(id)) refuse("Sharing this session is already in progress.");
    sharingIds.add(id);
    let attempted = false;
    try {
      const text = await this.effect(async () => {
        if (!await this.confirm(`Upload the ${savedId ? "selected saved" : "live"} session using OMP’s configured share service? Anyone with the complete link can read it.`,"Upload session")) return undefined;
        if (!savedId) { this.idle(); attempted = true; return this.session.runPrivateShare(); }
        try {
          return await withVerifiedSessionSnapshot(this.exe, this.cwd, savedId, this.scope(), async snapshot => {
            this.check();
            attempted = true;
            return (await runOmpCli(this.exe, ["share",snapshot], this.cwd, undefined, this.scope())).stdout;
          });
        } catch (err) {
          if (!attempted) refuse("The saved session could not be verified. No upload was attempted. Open the exact session to share it live.");
          throw err;
        }
      });
      if (text === undefined) return;
      this.check();
      const match = /^Share URL: (\S+)\r?$/m.exec(text);
      const url = match && new URL(match[1]);
      if (!url || !["https:","http:"].includes(url.protocol) || url.username || url.password || url.hash.length < 2 || /^Failed to share session:/m.test(text)) throw new Error();
      const gist = /^Gist: \S+\r?$/m.test(text), trimmed = /^Note: large content was trimmed/m.test(text);
      const pick = await vscode.window.showInformationMessage(`OMP shared the session${gist ? " using a secret gist" : ""}.${trimmed ? " Large content was trimmed by OMP." : ""}`,"Copy private link","Open private link");
      this.check();
      if (pick === "Copy private link") await vscode.env.clipboard.writeText(match![1]);
      if (pick === "Open private link") await vscode.env.openExternal(vscode.Uri.parse(match![1],true));
    } catch (err) {
      if (err instanceof HistoryNotice) throw err;
      if (!attempted) refuse("The session is not ready for sharing. No upload was attempted.");
      refuse("No usable private share result was confirmed. The session may already have been uploaded; no retry was made.");
    } finally { sharingIds.delete(id); }
  }
  private async mutate(cmd: {type:string; [field: string]:unknown}, leaf?: string | null) {
    await this.effect(async () => {
      this.idle();
      if (leaf !== undefined) {
        const latest = await this.session.call<{leafId:string|null}>({type:"get_entries",since:leaf ?? undefined});
        this.idle(); if (latest.leafId !== leaf) refuse(changed);
      }
      const summary = cmd.summarize ? {generation:this.generation, id:this.id, abortRequested:false} : undefined;
      if (summary) activeSummaries.set(this.session,summary);
      let result: Mutation;
      try {
        result = await this.session.call<Mutation>(cmd,300_000);
      } finally {
        if (summary) activeSummaries.delete(this.session);
      }
      if (result?.cancelled || result?.aborted) { void vscode.window.showInformationMessage("OMP cancelled the history change."); return; }
      if (summary?.abortRequested) void vscode.window.showInformationMessage("OMP completed the navigation despite the abort request.");
      if (cmd.type === "navigate_tree" && leaf === cmd.entryId && result?.editorText === undefined) return;
      this.check(false);
      if (cmd.type === "set_label") return; // A journal label doesn't replace the displayed transcript.
      const reloading = this.session.reloadMessages();
      this.generation = this.session.generation; // the acknowledged mutation synchronously rebinds the tab
      await reloading;
      this.check(cmd.type === "clear_context");
      this.id = this.identity();
      if (cmd.type === "switch_session" && this.id !== cmd.sessionId) refuse("OMP opened a continuation rather than the exact selected ID. Check the session before continuing.");
      const draft = result?.editorText ?? result?.text;
      if (draft) this.prefill?.(draft);
    });
  }
  private async entries(kind: "entries"|"tree"|"branch"|"fork", durableId?: string) {
    this.idle();
    let rows: EntryRow[], leafId: string | null;
    if (kind === "tree") {
      const r = await this.session.call<{tree:TreeNode[]; leafId:string|null}>({type:"get_tree"});
      rows = conversationRows(r.tree, r.leafId); leafId = r.leafId;
    } else {
      const r = await this.session.call<{entries:Entry[]; leafId:string|null}>({type:"get_entries"});
      rows = r.entries.map(entry=>({entry})); leafId = r.leafId;
    }
    if (kind === "branch") rows = rows.filter(row => isUserRequest(row.entry));
    if (kind === "fork") rows = rows.filter(row => row.entry.type === "message");
    if (durableId) {
      rows = rows.filter(row => row.entry.id === durableId);
      if (!rows.length) refuse("No eligible entry with that exact ID exists in this session.");
    }
    let offset = Math.max(0,Math.floor(Math.max(0,rows.findIndex(r=>r.entry.id===leafId))/pageSize)*pageSize);
    for (;;) {
      const window = rows.slice(offset,offset+pageSize);
      const items = window.map(({entry, label, branches, after}, i) => ({
        ...choice(String(i), [entry.id === leafId ? "$(check)" : "", entry.message?.role || entry.type, preview(label, 100)].filter(Boolean).join(" · "),
          [entry.id, branches && branches > 1 ? `${branches} branches` : undefined].filter(Boolean).join(" · ")),
        detail: [after && `After ${after}`, entry.message ? messageBody(entry.message,240) : bodyText(entry.content,240)].filter(Boolean).join(" · "),
      }));
      const title = kind === "tree" ? "Conversation tree" : kind === "branch" ? "Branch from user request" : kind === "fork" ? "Fork at message" : "Journal entries";
      const selected = durableId ? "0" : await this.pick(`${title} · active leaf ${leafId ?? "(none)"}`, [
        ...(offset ? [choice("back","Previous entries")] : []), ...items,
        ...(offset+pageSize < rows.length ? [choice("more","Next entries")] : []),
      ]);
      if (!selected) return;
      if (selected === "back" || selected === "more") { offset += selected === "more" ? pageSize : -pageSize; continue; }
      const row = window[Number(selected)];
      const entryId = row.entry.id;
      const pick = kind === "branch" || kind === "fork" ? kind : await this.pick(`Entry ${entryId}`, [
        choice("label","Set or remove label…"), choice("navigate","Navigate to entry"), choice("summary","Navigate with summary…"),
        ...(isUserRequest(row.entry) ? [choice("branch","Branch and edit this request")] : []),
        ...(row.entry.type === "message" ? [choice("fork","Fork at this message")] : []),
      ]);
      if (!pick) return;
      if (pick === "label") {
        const label = await this.input("Entry label (empty removes it)",row.label);
        if (label !== undefined) await this.mutate({type:"set_label",entryId,label:label || undefined},leafId);
      } else if (pick === "summary") {
        const instructions = await this.input("Summary instructions (optional; Escape to cancel)");
        if (instructions === undefined || !await this.confirm("Generate a branch summary using your model and move the active leaf?","Summarize and navigate")) return;
        // v19.4.7 has no native summary-started event. Its abort command can
        // overtake navigation setup. Offer an explicit request, never a claim
        // that cancelling this host window prevented model spend or a leaf move.
        await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
          title:"OMP branch summary · request abort from Session History",cancellable:false},
          () => this.mutate({type:"navigate_tree",entryId,summarize:true,customInstructions:instructions || undefined},leafId));
      } else if (await this.confirm(`Apply ${pick} at the selected entry?`, "Continue")) {
        await this.mutate({type:pick === "navigate" ? "navigate_tree" : pick,entryId},leafId);
      }
      return;
    }
  }
  private async pages() {
    const fetch = async (cursor?: string) => {
      this.idle();
      const page = await this.session.call<Page>({type:"get_messages_page",cursor,limit:pageSize});
      this.check(); return page;
    };
    let page = await fetch(), offset = 0;
    for (;;) {
      const picked = await this.pick(`OMP messages ${page.messages.length ? offset+1 : 0}–${offset+page.messages.length} of ${page.totalMessages}`, [
        ...(offset ? [choice("first","Return to first page")] : []),
        ...page.messages.map((m,i)=>({...choice(String(i),messageLabel(m),`#${offset+i+1}`),detail:messageBody(m,240)})),
        ...(page.nextCursor ? [choice("more","Next message page"),choice("last","Seek last page…")] : []),
      ]);
      if (!picked) return;
      if (picked === "first") { page = await fetch(); offset = 0; continue; }
      if (picked === "more" || picked === "last") {
        const advance = async () => {
          const cursor = page.nextCursor;
          if (!cursor || !page.messages.length || offset+page.messages.length >= page.totalMessages) refuse("OMP returned an invalid history page.");
          offset += page.messages.length;
          page = await fetch(cursor);
          if (page.nextCursor === cursor) refuse("OMP returned a repeating history cursor.");
        };
        if (picked === "more") await advance();
        else await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:"Seeking the end of OMP history",cancellable:true},async (progress,token)=>{
          while (page.nextCursor && !token.isCancellationRequested) { progress.report({message:`Read ${offset+page.messages.length} of ${page.totalMessages}`}); await advance(); }
        });
        continue;
      }
      const m = page.messages[Number(picked)];
      await this.showText(`${messageLabel(m)} (bounded message detail)\n\n${messageBody(m,16_384)}`);
    }
  }
}
