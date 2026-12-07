import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import * as vscode from "vscode";
import * as path from "path";
import { AttachmentService } from "../omp/attachmentService";
import { logWarn, showErrorLog } from "../omp/errorLog";
import { resolveSlashCommand } from "../omp/commandCatalog";
import { ExtensionUi, type UiPresentation } from "../omp/extensionUi";
import { projectAttachments, projectMessage, projectMessages } from "../omp/sessionHistory";
import type { SessionManager } from "../omp/sessionManager";
import { VoiceController } from "../omp/voice";
import { captureHistory, isShareCommand } from "./historyActions";
import { showOperatorActions } from "./operatorActions";
import { runSessionAction, sessionNotice } from "./sessionActions";
import type { TabManager } from "../omp/tabManager";
import { showToolFileLog } from "../omp/toolFileLog";
import type { FileSuggestItem, HostToWebview, SessionChange, SessionScope, WebviewToHost } from "../omp/types";

const localActions = ["new", "clear", "resume", "history", "tree", "branch", "rewind", "fork", "goal", "guided-goal", "queue", "hub", "subagents", "btw", "login", "logout", "live", "settings", "skills", "agents", "stop", "restart"];

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "ompChatExtend.sidebar";

  private view?: vscode.WebviewView;
  private readonly disposables: vscode.Disposable[] = [];
  private bound?: SessionScope;
  private viewReady = false;
  private displayName: string = "";
  private readonly interactions: ExtensionUi;
  private readonly voices = new Map<string, VoiceController>();
  private readonly extensionTitles = new Map<string, string>();
  private readonly extensionStatus = new Map<string, Map<string, { text: string; below: boolean }>>();
  private readonly pendingDrafts = new Map<string, { generation: number; text: string; append: boolean }>();
  private readonly pendingFailures = new Map<string, { generation: number; text: string }>();
  private prediction?: { tabId: string; generation: number; requestId: number; text: string; position: number; suggestion?: string };
  private fileSearch?: vscode.CancellationTokenSource;
  private showThinking = true;
  private showTerminal = true;
  private showTools = true;
  private get wordPrediction(): boolean {
    return vscode.workspace.getConfiguration("ompChatExtend").get<boolean>("wordPrediction", false);
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly sessions: TabManager,
    private readonly storageUri: vscode.Uri,
    private readonly workspaceState?: vscode.Memento,
  ) {
    this.interactions = new ExtensionUi(id => sessions.getSession(id), event => this.present(event));
    this.displayName = this.resolveDisplayName();
    this.showThinking =
      this.workspaceState?.get<boolean>("ompChatExtend.showThinking") ??
      vscode.workspace.getConfiguration("ompChatExtend").get<boolean>("showThinking", true);
    this.showTerminal =
      this.workspaceState?.get<boolean>("ompChatExtend.showTerminal") ??
      vscode.workspace.getConfiguration("ompChatExtend").get<boolean>("showTerminal", true);
    this.showTools =
      this.workspaceState?.get<boolean>("ompChatExtend.showTools") ??
      vscode.workspace.getConfiguration("ompChatExtend").get<boolean>("showTools", true);
    this.disposables.push(
      sessions.onDidChange(({ tabId, change }) => this.changed(tabId, change)),
      sessions.onWireEvent(({ tabId, session, event }) => {
        if (event.type === "connection_closed") {
          this.interactions.clear(tabId);
          this.voices.get(tabId)?.dispose();
          this.voices.delete(tabId);
          this.extensionStatus.delete(tabId);
          this.extensionTitles.delete(tabId);
          this.pendingDrafts.delete(tabId);
          this.pendingFailures.delete(tabId);
          return;
        }
        if (event.type === "extension_ui_request") {
          this.interactions.onWireEvent(tabId, session.generation, event);
        } else if (event.type.startsWith("dictation_") || event.type.startsWith("live_")) {
          this.voices.get(tabId)?.handleEvent(event);
        } else if (event.type === "command_output" || event.type === "notice" || (this.visible && tabId === sessions.getActiveId())) {
          const notice = sessionNotice(event, session);
          if (notice && this.visible && this.isOrigin({tabId, generation: session.generation})) this.post({ type: "notice", ...notice });
          else if (notice?.severity === "error") this.pendingFailures.set(tabId, { generation: session.generation, text: notice.text });
        }
      }),
    );

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration("ompChatExtend.showThinking") ||
          e.affectsConfiguration("ompChatExtend.showTerminal") ||
          e.affectsConfiguration("ompChatExtend.showTools") ||
          e.affectsConfiguration("ompChatExtend.thinking") ||
          e.affectsConfiguration("ompChatExtend.model") ||
          e.affectsConfiguration("ompChatExtend.wordPrediction")
        ) {
          const cfg = vscode.workspace.getConfiguration("ompChatExtend");
          if (e.affectsConfiguration("ompChatExtend.showThinking")) this.showThinking = cfg.get("showThinking", true);
          if (e.affectsConfiguration("ompChatExtend.showTerminal")) this.showTerminal = cfg.get("showTerminal", true);
          if (e.affectsConfiguration("ompChatExtend.showTools")) this.showTools = cfg.get("showTools", true);
          this.postConfig();
        }
      }),
    );
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;
    this.viewReady = false;
    this.bound = undefined;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.onDidChangeVisibility(() => {
      if (this.view !== webviewView) return;
      this.prediction = undefined;
      this.fileSearch?.cancel();
      if (!this.visible) {
        this.bound = undefined;
        for (const voice of this.voices.values()) void voice.disconnect();
        return;
      }
      const session = this.sessions.active();
      this.postState();
      if (vscode.workspace.isTrusted && session.getStatus().state === "stopped") {
        void session.ensureStarted().catch(err => {
          if (session === this.sessions.active()) this.post({ type: "error", message: String(err) });
        });
      }
    });
    webviewView.webview.onDidReceiveMessage(async (raw: WebviewToHost) => {
      if (this.view !== webviewView) return;
      try {
        await this.onMessage(raw);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (this.view === webviewView && (raw.type === "ready" || this.isOrigin(raw))) this.post({ type: "error", message });
      }
    });

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.viewReady = false;
        this.bound = undefined;
        this.prediction = undefined;
        this.fileSearch?.cancel();
        for (const voice of this.voices.values()) void voice.disconnect();
        this.view = undefined;
      }
    });
  }

  async newChat(): Promise<void> {
    await this.sessions.newChat();
  }

  stop(): void {
    this.sessions.abort();
  }

  async restart(): Promise<void> {
    await this.sessions.restart();
  }

  revealAttachments(): void {
    if (this.visible) this.post({ type: "attachments", attachments: projectAttachments(this.sessions.getAttachments()) });
  }

  async attachEditor(kind: "current" | "selection"): Promise<void> {
    if (await this.attachments().attachEditor(kind)) await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
  }

  async attachFiles(): Promise<void> {
    await this.attachments().attachFiles();
    await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
  }

  async attachFolder(): Promise<void> {
    await this.attachments().attachFolder();
    await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
  }

  async attachPaths(paths: string[]): Promise<void> {
    await this.attachments().attachPaths(paths);
    await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
  }

  async showAttachMenu(): Promise<void> {
    await this.attachments().showAttachMenu();
    await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
  }

  async attachTerminal(): Promise<void> {
    const attached = await this.attachments().attachTerminalOutput();
    if (!attached) {
      return;
    }
    await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
  }

  private attachments(session = this.sessions.active()): AttachmentService {
    const generation = session.generation;
    return new AttachmentService({
      addAttachment: item => {
        if (!vscode.workspace.isTrusted || session.generation !== generation) throw new Error("The attachment's original session changed.");
        return session.addAttachment(item);
      },
    }, this.storageUri);
  }

  private get visible(): boolean {
    return this.viewReady && this.view?.visible === true;
  }

  private isOrigin(scope: SessionScope): boolean {
    return this.sessions.getActiveId() === scope.tabId &&
      this.sessions.getSession(scope.tabId)?.generation === scope.generation;
  }

  private async onMessage(msg: WebviewToHost): Promise<void> {
    if (!msg || typeof msg !== "object" || this.view === undefined) return;
    if (msg.type === "ready") {
      this.viewReady = true;
      if (!this.visible) return;
      this.postState();
      if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace to start OMP.");
      await this.sessions.ensureStarted();
      return;
    }
    if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace to use OMP.");
    if (msg.type === "voicePeer") {
      if (this.sessions.getSession(msg.tabId)?.generation === msg.generation) {
        await this.voices.get(msg.tabId)?.handleMessage(msg);
      }
      return;
    }
    if (!this.visible || !this.isOrigin(msg)) return;
    const session = this.sessions.active();
    switch (msg.type) {
      case "send": {
        if (typeof msg.text !== "string") break;
        if (msg.text.trimStart().startsWith("/")) await this.slash(session, msg.tabId, msg.text, undefined, msg.streamingBehavior);
        else await session.send(msg.text, msg.streamingBehavior);
        break;
      }
      case "predictWord": {
        if (!this.wordPrediction || typeof msg.text !== "string" || msg.text.length > 16_384 ||
          !Number.isInteger(msg.position) || msg.position < 0 || msg.position > msg.text.length || !Number.isSafeInteger(msg.requestId)) break;
        const pending = { tabId: msg.tabId, generation: msg.generation, text: msg.text, position: msg.position, requestId: msg.requestId };
        this.prediction = pending;
        const { suffix } = await session.call<{ suffix: string | null }>({ type: "predict_word", text: msg.text, cursor: msg.position });
        if (this.prediction === pending && this.visible && this.isOrigin(msg) && this.wordPrediction && suffix) {
          this.prediction = { ...pending, suggestion: suffix };
          this.post({ type: "prediction", ...pending, suggestion: suffix });
        }
        break;
      }
      case "predictionFeedback": {
        const p = this.prediction;
        if (p?.suggestion && this.isOrigin(p) && p.suggestion === msg.suggestion && p.text === msg.text &&
          p.position === msg.position && typeof msg.accepted === "boolean") {
          this.prediction = undefined;
          await session.call({ type: "predict_word_feedback", text: p.text, cursor: p.position, suggestion: p.suggestion, accepted: msg.accepted });
        }
        break;
      }
      case "messagePage": {
        const m = session.getMessages().find(item => item.id === msg.id);
        if (m && Number.isSafeInteger(msg.endIndex) && msg.endIndex > 0) this.post({ type: "messagePage", message: projectMessage(m, msg.endIndex) });
        break;
      }
      case "openMessage":
      case "openToolResult": {
        const m = session.getMessages().find(item => item.id === msg.id);
        if (!m) throw new Error("This message is outside the loaded window. Open it in Session History.");
        const value = msg.type === "openToolResult" ? await session.getToolResult(msg.id, msg.toolId)
          : m.parts.flatMap(p => p.kind === "text" ? [this.showThinking ? p.text : p.text.replace(/<(think|thought)>[\s\S]*?(?:<\/\1>|$)/gi, "")] :
              p.kind === "thinking" && this.showThinking ? [p.text] : []).join("\n\n");
        if (!this.isOrigin(msg) || !this.visible) break;
        if (value == null) throw new Error("This output is no longer in the live window. Use Session History or its OMP spill reference.");
        const blocks: unknown = Array.isArray(value) ? value : typeof value === "object" && "content" in value ? value.content : undefined;
        if (Array.isArray(blocks)) {
          const images = blocks.filter((b): b is { type: "image"; mimeType: string; data: string } =>
            b?.type === "image" && /^image\/(?:png|jpeg|webp|gif|bmp)$/.test(b.mimeType) &&
            typeof b.data === "string" && b.data.length > 0 && b.data.length <= 4 * 1024 * 1024);
          if (images.length) {
            const choices = images.map((image, i) => ({ label: `Preview image ${i + 1}`, description: image.mimeType, image }));
            const picked = blocks.length === 1 ? choices[0] : await vscode.window.showQuickPick<{ label: string; image?: (typeof images)[number] }>([
              ...choices, { label: "Open complete result as text" },
            ], { title: "OMP tool result" });
            if (!picked || !this.visible || !this.isOrigin(msg)) break;
            if (picked.image) {
              const { data, mimeType } = picked.image;
              this.post({ type: "toolImage", src: `data:${mimeType};base64,${data}`, alt: picked.label });
              break;
            }
          }
        }
        const content = typeof value === "string" ? value : JSON.stringify(value, function(key, field) {
          return key === "data" && this?.type === "image" && typeof field === "string"
            ? `[${this.mimeType || "image"}; ${field.length} base64 characters omitted]` : field;
        }, 2);
        const doc = await vscode.workspace.openTextDocument({ content, language: "plaintext" });
        if (this.isOrigin(msg)) await vscode.window.showTextDocument(doc, { preview: true });
        break;
      }
      case "stop":
        this.sessions.abort();
        break;
      case "newChat":
        await this.sessions.newChat();
        break;
      case "switchTab":
        await this.sessions.switchTab(msg.id);
        break;
      case "closeTab":
        await this.sessions.closeTab(msg.id);
        break;
      case "tabContextMenu":
        await this.showTabContextMenu(msg.id);
        break;
      case "restart":
        await this.sessions.restart();
        break;
      case "history":
        await this.historyActions("saved", msg.tabId);
        break;
      case "browseTranscript":
        await this.history(msg.tabId)?.run("pages");
        break;
      case "moreMenu":
        await this.showMoreMenu();
        break;
      case "pickModel":
        await this.sessionActions("model");
        break;
      case "pickThinkingLevel":
        await this.sessionActions("thinking");
        break;
      case "setThinkingLevel":
        await this.sessions.setThinkingLevel(msg.level || "");
        break;
      case "setApprovalMode":
        if (!["always-ask", "always-ask-cached", "write", "yolo"].includes(msg.mode)) throw new Error("Unknown OMP approval mode.");
        if (msg.mode === "yolo" && await vscode.window.showWarningMessage("Allow OMP tools without asking in this session?", { modal: true }, "Allow") !== "Allow") break;
        if (this.isOrigin(msg)) await session.restart({ approvalMode: msg.mode });
        break;
      case "toggleAdvisor":
        await this.sessions.toggleAdvisor();
        break;
      case "showUsage": {
        await this.sessionActions("session-stats");
        break;
      }
      case "showTogglesMenu":
        await this.showTogglesMenu();
        break;
      case "toggleThinkingVisibility":
        await this.toggleThinkingVisibility();
        break;
      case "toggleTerminalVisibility":
        await this.toggleTerminalVisibility();
        break;
      case "toggleToolsVisibility":
        await this.toggleToolsVisibility();
        break;
      case "attachMenu":
        await this.showAttachMenu();
        break;
      case "attachFiles":
        await this.attachFiles();
        break;
      case "attachFolder":
        await this.attachFolder();
        break;
      case "attachTerminal":
        await this.attachTerminal();
        break;
      case "attachPaths": {
        if (!Array.isArray(msg.paths)) break;
        const attachments = this.attachments(session);
        for (const item of msg.paths) {
          const uri = await this.resolveWorkspaceUri(item, session);
          if (session.generation !== msg.generation) return;
          if (uri) await attachments.attachFsPath(uri.fsPath);
        }
        break;
      }
      case "attachImage": {
        const attachment = await this.attachments(session).attachImageBase64(msg);
        if (!this.visible || !this.isOrigin(msg)) return;
        this.post({
          type: "inlineImage",
          tabId: msg.tabId, generation: msg.generation,
          clientId: typeof msg.clientId === "string" ? msg.clientId : undefined,
          attachment: projectAttachments([attachment])[0],
        });
        break;
      }
      case "attachTextFile":
        await this.attachments(session).attachTextFile(msg);
        break;
      case "removeAttachment":
        this.sessions.removeAttachment(msg.id);
        break;
      case "promoteQueued":
        if (msg.queue === "followUp") await session.promoteQueued(msg.index, msg.text);
        break;
      case "removeQueued":
      case "recallQueued": {
        if ((msg.queue !== "steering" && msg.queue !== "followUp") || !Number.isSafeInteger(msg.index) || typeof msg.text !== "string") break;
        const result = await session.removeQueued(msg.queue, msg.index, msg.text);
        if (msg.type === "recallQueued" && result.removed && session.generation === msg.generation) {
          const attachments = this.attachments(session);
          this.draft(msg.tabId, msg.generation, msg.text, true);
          for (const image of result.images ?? []) {
            await attachments.attachImageBase64({ name: "queue-image", mimeType: image.mimeType, base64: image.data });
          }
          if (result.imagesDropped) void vscode.window.showWarningMessage("OMP removed the message but could not restore every attached image.");
        }
        break;
      }
      case "copy":
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.setStatusBarMessage("Copied to clipboard", 1500);
        break;
      case "insert": {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          vscode.window.showInformationMessage("Open an editor to insert text.");
          break;
        }
        await editor.edit((builder) => {
          builder.insert(editor.selection.active, msg.text);
        });
        break;
      }
      case "openExternal": {
        const url = this.webUrl(msg.url);
        if (url) await vscode.env.openExternal(url);
        else {
          const uri = await this.resolveWorkspaceUri(msg.url, session);
          if (!this.isOrigin(msg)) return;
          if (!uri) throw new Error("Only web links and files in this workspace can be opened.");
          await vscode.commands.executeCommand("vscode.open", uri);
        }
        break;
      }
      case "searchFiles":
        if (typeof msg.query === "string" && msg.query.length <= 1024 && Number.isSafeInteger(msg.requestId)) await this.searchFiles(msg);
        break;
      case "runSlashCommand":
        if (typeof msg.command === "string" && typeof msg.source === "string") {
          const name = msg.command.replace(/^\//, "");
          await this.slash(session, msg.tabId, `/${name}${msg.args ? ` ${msg.args}` : ""}`, { name, source: msg.source }, msg.streamingBehavior);
        }
        break;
      case "answerUiQuestion": {
        const { id, tabId, generation, type: _type, ...answer } = msg;
        this.interactions.answer(tabId, generation, id, answer);
        break;
      }
      case "openFile": {
        const uri = await this.resolveWorkspaceUri(msg.path, session);
        if (!this.isOrigin(msg)) return;
        if (!uri) {
          vscode.window.showWarningMessage(`Could not open ${msg.path}`);
          break;
        }
        try {
          const lower = uri.fsPath.toLowerCase();
          const isImage = /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(lower);
          if (isImage) {
            await vscode.commands.executeCommand("vscode.open", uri);
            break;
          }
          const doc = await vscode.workspace.openTextDocument(uri);
          if (!this.isOrigin(msg)) return;
          const editor = await vscode.window.showTextDocument(doc, { preview: false });
          const line =
            typeof msg.line === "number" && msg.line >= 1 ? Math.floor(msg.line) : undefined;
          if (line) {
            const endLineRaw =
              typeof msg.endLine === "number" && msg.endLine >= line
                ? Math.floor(msg.endLine)
                : line;
            const maxLine = Math.max(doc.lineCount, 1);
            const startLine = Math.min(line, maxLine) - 1;
            const endLine = Math.min(endLineRaw, maxLine) - 1;
            const start = new vscode.Position(startLine, 0);
            const end = doc.lineAt(endLine).range.end;
            const range = new vscode.Range(start, end);
            editor.selection = new vscode.Selection(start, end);
            editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logWarn(`Could not open ${msg.path}`, err);
          vscode.window.showWarningMessage(`Could not open ${msg.path}: ${message}`);
        }
        break;
      }
      default:
        break;
    }
  }

  private webUrl(raw: unknown): vscode.Uri | undefined {
    if (typeof raw !== "string") return;
    try {
      const url = new URL(raw);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
      return vscode.Uri.parse(url.href);
    } catch { return; }
  }

  private async resolveWorkspaceUri(raw: unknown, session: SessionManager): Promise<vscode.Uri | undefined> {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) return;
    if (/^[a-z][a-z\d+.-]*:/i.test(raw) && !/^file:\/\//i.test(raw) && !/^[A-Z]:[\\/]/i.test(raw)) return;
    const cwd = session.getWorkspaceCwdPath();
    const file = raw.startsWith("file://") ? vscode.Uri.parse(raw).fsPath : path.resolve(cwd, raw);
    try {
      const canonical = await realpath(file);
      // A session can move outside the trusted VS Code folders. Its new cwd resolves
      // relative references but grants no new filesystem access to the webview.
      for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
        const root = await realpath(uri.fsPath);
        const rel = path.relative(root, canonical);
        if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
          return uri.with({ path: vscode.Uri.file(canonical).path });
        }
      }
      if (session.getAttachments().some(a => a.fsPath === canonical)) return vscode.Uri.file(canonical);
    } catch { return; }
  }

  private resolveDisplayName(): string {
    const fromConfig = vscode.workspace.getConfiguration("ompChatExtend").get<string>("displayName", "");
    if (fromConfig && fromConfig.trim()) {
      return fromConfig.trim();
    }
    // Best-effort first name from OS user.
    const user = process.env.USER || process.env.USERNAME || "";
    if (!user) {
      return "";
    }
    return user.charAt(0).toUpperCase() + user.slice(1);
  }

  private settings() {
    const session = this.sessions.active();
    return {
      showThinking: this.showThinking, showTerminal: this.showTerminal, showTools: this.showTools,
      model: session.getModelLabel(), thinkingLevel: session.getThinkingLevel(), reasoningSupported: session.isReasoningSupported(),
      advisorEnabled: session.isAdvisorEnabled(), approvalMode: session.getApprovalMode(),
      displayName: this.displayName, wordPrediction: this.wordPrediction, contextUsage: session.getContextUsage(),
    };
  }

  private postConfig(): void {
    if (this.visible) this.post({ type: "config", ...this.settings() });
  }

  private statusLines(tabId: string) {
    const above: string[] = [], below: string[] = [];
    this.extensionStatus.get(tabId)?.forEach(item => (item.below ? below : above).push(item.text));
    return { above, below };
  }

  private postState(): void {
    if (!this.visible) return;
    const tabId = this.sessions.getActiveId();
    const session = this.sessions.active();
    const generation = session.generation;
    this.bound = { tabId, generation };
    this.view!.description = this.extensionTitles.get(tabId);
    const history = session.getMessages();
    const messages = projectMessages(history);
    const { above, below } = this.statusLines(tabId);
    this.post({ type: "ready", ...this.bound, ...this.settings(), activeTabId: tabId, tabs: this.sessions.getTabs(),
      status: session.getStatus(), messages, historyTruncated: history.length > messages.length || session.hasEarlierHistory(), attachments: projectAttachments(session.getAttachments()),
      commands: this.commandsFor(session), queue: session.getQueue(), uiQuestion: this.interactions.current(tabId, generation),
      extensionStatus: above, extensionStatusBelow: below });
    const failure = this.pendingFailures.get(tabId);
    if (failure) {
      this.pendingFailures.delete(tabId);
      if (failure.generation === generation) this.post({ type: "notice", severity: "error", text: failure.text });
    }
    const pending = this.pendingDrafts.get(tabId);
    if (pending) {
      this.pendingDrafts.delete(tabId);
      if (pending.generation === generation) this.draft(tabId, generation, pending.text, pending.append);
    }
    this.voices.get(tabId)?.reveal();
  }

  private commandsFor(session: SessionManager) {
    const commands = session.getCommands();
    const names = new Set(commands.flatMap(c => [c.name, ...c.aliases ?? []]));
    return [...commands, ...localActions.filter(name => !names.has(name)).map(name => ({ name, source: "vscode" }))];
  }

  private changed(tabId: string, change: SessionChange): void {
    if (!this.visible) return;
    const active = this.sessions.getActiveId();
    const session = this.sessions.active();
    if (!this.bound || this.bound.tabId !== active || this.bound.generation !== session.generation) {
      this.prediction = undefined;
      this.fileSearch?.cancel();
      this.postState();
      return;
    }
    if (change.type === "tabs") { this.post({ type: "tabs", activeTabId: active, tabs: this.sessions.getTabs() }); return; }
    if (tabId !== active) return;
    switch (change.type) {
      case "reset": this.postState(); break;
      case "messageStart": case "messageEnd": case "toolUpdate": this.post(change); break;
      case "partDelta": this.post(change.delta.length > 16_384 ? { ...change, delta: change.delta.slice(0, 16_384) } : change); break;
      case "config": this.postConfig(); break;
      case "status": this.post({ type: "status", status: session.getStatus() }); break;
      case "queue": this.post({ type: "queue", queue: session.getQueue() }); break;
      case "commands": this.post({ type: "commands", commands: this.commandsFor(session) }); break;
      case "attachments": this.post({ type: "attachments", attachments: projectAttachments(session.getAttachments()) }); break;
    }
  }

  private post(message: HostToWebview): void {
    if (this.visible) void this.view!.webview.postMessage({ ...this.bound, ...message });
  }

  private draft(tabId: string, generation: number, text: string, append = false): void {
    if (this.sessions.getSession(tabId)?.generation !== generation) return;
    if (this.visible && this.isOrigin({ tabId, generation })) {
      this.post({ type: "composerPrefill", tabId, generation, text, append });
    } else {
      const old = this.pendingDrafts.get(tabId);
      const merge = append && old?.generation === generation;
      this.pendingDrafts.set(tabId, { generation, text: merge ? `${old.text}\n${text}` : text, append: merge ? old.append : append });
    }
  }

  private present(e: UiPresentation): void {
    const { tabId, generation } = e;
    const active = this.isOrigin(e);
    switch (e.type) {
      case "uiQuestion": if (active) this.post({ type: "uiQuestion", question: e.question }); break;
      case "set_editor_text": this.draft(tabId, generation, e.text); break;
      case "setTitle": {
        const title = e.title?.slice(0, 256);
        if (title) this.extensionTitles.set(tabId, title); else this.extensionTitles.delete(tabId);
        if (active && this.view) this.view.description = title;
        break;
      }
      case "setStatus": case "setWidget": {
        const statuses = this.extensionStatus.get(tabId) ?? new Map<string, { text: string; below: boolean }>();
        const key = e.type === "setStatus" ? `status:${e.statusKey}` : `widget:${e.widgetKey}`;
        let text = e.type === "setStatus" ? e.statusText?.slice(0, 2000) ?? "" : "";
        if (e.type === "setWidget") {
          for (const line of e.widgetLines ?? []) {
            if (text.length >= 2000) break;
            text += (text ? "\n" : "") + line.slice(0, 2000 - text.length);
          }
        }
        if (text) {
          if (!statuses.has(key) && statuses.size >= 24) statuses.delete(statuses.keys().next().value!);
          statuses.set(key, { text: text.slice(0, 2000), below: e.type === "setWidget" && e.widgetPlacement === "belowEditor" });
        } else statuses.delete(key);
        this.extensionStatus.set(tabId, statuses);
        if (active) {
          const { above, below } = this.statusLines(tabId);
          this.post({ type: "extensionStatus", items: above, below });
        }
        break;
      }
      case "notify":
        if (active && this.visible) this.post({ type: "notice", severity: e.notifyType === "error" ? "error" : e.notifyType === "warning" ? "warning" : "info", text: e.message });
        else void vscode.window.showInformationMessage(e.message);
        break;
      case "open_url": {
        const url = this.webUrl(e.url);
        if (!url || !active) break;
        void vscode.window.showInformationMessage(`OMP wants to open ${url.authority}.`, { modal: true, detail: e.instructions }, "Open").then(choice => {
          if (choice === "Open" && this.isOrigin(e) && vscode.workspace.isTrusted) return vscode.env.openExternal(url);
          return false;
        });
        break;
      }
    }
  }

  private getHtml(webview: vscode.Webview): string {
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "chat.css"),
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "chat.js"),
    );
    const formUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "omp-form.js"));
    const voiceUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "omp-voice.js"));
    const nonce = randomBytes(18).toString("base64");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data: blob:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>OMP Chat</title>
</head>
<body>
  <div id="app">
    <div id="dropOverlay" class="drop-overlay" hidden>
      <div class="drop-card">Drop to attach</div>
    </div>

    <div class="tabstrip" id="tabstrip" aria-label="Chat tabs">
      <div class="tabs" id="tabs"></div>
      <div class="tab-actions">
        <span id="statusDot" class="status-dot" title="status"></span>
        <button id="newChatBtn" class="icon-btn tab-action" title="New session" aria-label="New session">
          <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path fill="currentColor" d="M8.75 1.75a.75.75 0 0 0-1.5 0v5.5h-5.5a.75.75 0 0 0 0 1.5h5.5v5.5a.75.75 0 0 0 1.5 0v-5.5h5.5a.75.75 0 0 0 0-1.5h-5.5v-5.5Z"/>
          </svg>
        </button>
        <button id="moreBtn" class="icon-btn tab-action" title="Settings" aria-label="Settings">
          <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path fill="currentColor" d="M6.5 1.1a1.5 1.5 0 0 1 3 0l.08.46a1.5 1.5 0 0 0 2.1 1.08l.42-.2a1.5 1.5 0 0 1 2.04 1.95l-.25.4a1.5 1.5 0 0 0 .56 2.1l.43.2a1.5 1.5 0 0 1 0 2.72l-.43.2a1.5 1.5 0 0 0-.56 2.1l.25.4a1.5 1.5 0 0 1-2.04 1.95l-.42-.2a1.5 1.5 0 0 0-2.1 1.08L9.5 14.9a1.5 1.5 0 0 1-3 0l-.08-.46a1.5 1.5 0 0 0-2.1-1.08l-.42.2a1.5 1.5 0 0 1-2.04-1.95l.25-.4a1.5 1.5 0 0 0-.56-2.1l-.43-.2a1.5 1.5 0 0 1 0-2.72l.43-.2a1.5 1.5 0 0 0 .56-2.1l-.25-.4A1.5 1.5 0 0 1 4.3 2.44l.42.2a1.5 1.5 0 0 0 2.1-1.08L6.5 1.1ZM8 5.5A2.5 2.5 0 1 0 8 10.5 2.5 2.5 0 0 0 8 5.5Z"/>
          </svg>
        </button>
        <button id="historyBtn" class="icon-btn tab-action" title="History" aria-label="History">
          <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path fill="currentColor" d="M1.5 8a6.5 6.5 0 1 1 1.61 4.263.75.75 0 1 1 1.025-1.096A5 5 0 1 0 3 8H1.75A.75.75 0 0 1 1.5 8Z"/>
            <path fill="currentColor" d="M8.75 4.75a.75.75 0 0 0-1.5 0v3.5c0 .192.168.1.5.53l2.5 1.5a.75.75 0 1 0 .75-1.3L8.75 7.8V4.75Z"/>
            <path fill="currentColor" d="M4.28 1.22a.75.75 0 0 1 0 1.06L2.81 3.75H5.5a.75.75 0 0 1 0 1.5H1.75a.75.75 0 0 1-.75-.75V1.75a.75.75 0 0 1 1.5 0v1.69l1.72-1.72a.75.75 0 0 1 1.06 0Z"/>
          </svg>
        </button>
      </div>
    </div>

    <div id="activeQuestion" class="active-question" hidden></div>
    <div id="uiQuestion" class="ui-question" hidden></div>
    <div id="voice-status"></div>

    <main id="messages" class="messages"></main>

    <section id="empty" class="empty visible">
      <div class="greeting">
        <svg class="sparkle" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6.5 8.25h11M9 8.25V16.4c0 .75-.3 1.15-.95 1.15-.3 0-.58-.08-.82-.22M15 8.25V16.4c0 .75.3 1.15.95 1.15.3 0 .58-.08.82-.22" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <h1 id="greetingTitle">How can I help you?</h1>
      </div>
      <div class="suggestions">
        <button class="chip" data-prompt="Open a pull request for my current changes.">
          <span class="chip-icon">⎇</span>
          <span class="chip-title">Create PR</span>
          <span class="chip-sub">Open a pull request for…</span>
        </button>
        <button class="chip" data-prompt="Walk me through how this project works, starting from the entrypoints.">
          <span class="chip-icon">◇</span>
          <span class="chip-title">Explain code</span>
          <span class="chip-sub">Walk me through how this…</span>
        </button>
        <button class="chip" data-prompt="Help me resolve TypeScript and compile/lint errors in this workspace.">
          <span class="chip-icon">⚠</span>
          <span class="chip-title">Fix errors</span>
          <span class="chip-sub">Help me resolve TypeScript…</span>
        </button>
        <button class="chip" data-prompt="Write unit tests for the selected code or current file.">
          <span class="chip-icon">▣</span>
          <span class="chip-title">Generate unit tests</span>
          <span class="chip-sub">Write unit tests for…</span>
        </button>
      </div>
    </section>

    <div id="imagePreview" class="image-preview" hidden>
      <button type="button" class="image-preview-backdrop" data-action="close-image-preview" aria-label="Close preview"></button>
      <div class="image-preview-card" role="dialog" aria-modal="true" aria-label="Image preview">
        <img id="imagePreviewImg" alt="Preview" />
        <div class="image-preview-actions">
          <button type="button" data-action="open-image-file" class="primary" hidden>Open file</button>
          <button type="button" data-action="close-image-preview">Close</button>
        </div>
      </div>
    </div>
    <footer class="composer-wrap">
      <div id="activeStatusBar" class="active-status-bar" hidden aria-live="polite">
        <span class="active-status-spinner" aria-hidden="true"></span>
        <span id="activeStatusTime" class="active-status-time">0s</span>
        <span class="active-status-dot" aria-hidden="true">·</span>
        <span id="activeStatusLabel" class="active-status-label">Thinking…</span>
      </div>
      <div class="composer">
        <div id="queuePanel" class="queue-panel" hidden>
          <button id="queueToggle" class="queue-toggle" type="button" aria-expanded="false" aria-controls="queueMenu" title="Queued messages">
            <span class="queue-toggle-icon" aria-hidden="true">☰</span>
            <span id="queueToggleLabel" class="queue-toggle-label">0 queued</span>
            <span class="chev" aria-hidden="true">▴</span>
          </button>
          <div id="queueMenu" class="queue-menu" hidden role="menu" aria-label="Queued messages">
            <div class="queue-menu-header">
              <span>Queued</span>
              <button type="button" class="queue-menu-close" data-action="close-queue-menu" title="Close">×</button>
            </div>
            <div id="queueList" class="queue-list"></div>
          </div>
        </div>
        <div id="suggest" class="suggest" hidden>
          <div id="suggestHeader" class="suggest-header"></div>
          <div id="suggestList" class="suggest-list" role="listbox"></div>
        </div>
        <div id="thinkingPopover" class="dropdown-popover thinking-popover" hidden></div>
        <div id="approvalPopover" class="dropdown-popover approval-popover" hidden></div>
        <div id="togglesPopover" class="dropdown-popover toggles-popover" hidden></div>
        <div id="attachments" class="attachments"></div>
        <div id="input" class="composer-input" role="textbox" aria-multiline="true" contenteditable="true" data-placeholder="Plan, @ for context, / for commands — Enter queues while generating"></div>
        <div class="composer-actions">
          <div class="left-actions">
            <button id="modelBtn" class="pill" title="Select model">
              <span id="modelLabel" class="pill-label">Model</span>
              <span class="chev">▾</span>
            </button>
            <button id="thinkingBtn" class="pill" title="Thinking / reasoning level">
              <span id="thinkingLabel" class="pill-label">Thinking</span>
              <span class="chev">▾</span>
            </button>
            <button id="approvalBtn" class="pill" title="OMP's effective approval mode">
              <span id="approvalLabel" class="pill-label">Approval</span>
              <span class="chev">▾</span>
            </button>
            <button id="usageBtn" class="usage-chip" title="Context usage this session" type="button">
              <svg id="usageRing" class="usage-ring" viewBox="0 0 28 28" aria-hidden="true">
                <circle class="usage-track" cx="14" cy="14" r="11"></circle>
                <circle id="usageProgress" class="usage-progress" cx="14" cy="14" r="11"></circle>
              </svg>
              <span id="usageLabel" class="usage-label">0%</span>
            </button>
          </div>
          <div class="right-actions">
            <button id="togglesBtn" class="icon-btn composer-icon" title="Toggles (Advisor, Thinking visibility, Expand all)" aria-label="Toggles" type="button">
              <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true">
                <path d="M11.5 2a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 7a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM11.5 11a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM1 3.5a.5.5 0 0 1 .5-.5h8a.5.5 0 0 1 0 1h-8a.5.5 0 0 1-.5-.5zm0 5a.5.5 0 0 1 .5-.5h1a.5.5 0 0 1 0 1h-1a.5.5 0 0 1-.5-.5zm5 0a.5.5 0 0 1 .5-.5h8a.5.5 0 0 1 0 1h-8a.5.5 0 0 1-.5-.5zm-5 5a.5.5 0 0 1 .5-.5h8a.5.5 0 0 1 0 1h-8a.5.5 0 0 1-.5-.5z"/>
              </svg>
            </button>
            <button id="attachBtn" class="icon-btn composer-icon" title="Attach" aria-label="Attach">
              <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <path fill="currentColor" d="M13.56 3.56a2.25 2.25 0 0 0-3.18 0L3.66 10.28a3.25 3.25 0 0 0 4.6 4.6l5.65-5.66-.71-.7-5.65 5.65a2.25 2.25 0 1 1-3.18-3.18l6.72-6.72a1.25 1.25 0 1 1 1.77 1.77L6.86 12.04l-.71-.7 6.36-6.37a2.25 2.25 0 0 0 0-3.18z"/>
              </svg>
            </button>
            <button id="attachFilesBtn" class="ghost" title="Attach files">Files</button>
            <button id="attachFolderBtn" class="ghost" title="Attach folder">Folder</button>
            <button id="stopBtn" class="secondary" title="Stop" hidden>■</button>
            <button id="sendBtn" class="primary" title="Send">↑</button>
          </div>
        </div>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${formUri}"></script>
  <script nonce="${nonce}" src="${voiceUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  toggleCollapseAll(expand?: boolean): void {
    this.post({ type: "toggleCollapseAll", expand });
  }

  async toggleThinkingVisibility(): Promise<void> {
    this.showThinking = !this.showThinking;
    void this.workspaceState?.update("ompChatExtend.showThinking", this.showThinking);
    this.postConfig();
  }

  async toggleTerminalVisibility(): Promise<void> {
    this.showTerminal = !this.showTerminal;
    void this.workspaceState?.update("ompChatExtend.showTerminal", this.showTerminal);
    this.postConfig();
  }

  async toggleToolsVisibility(): Promise<void> {
    this.showTools = !this.showTools;
    void this.workspaceState?.update("ompChatExtend.showTools", this.showTools);
    this.postConfig();
  }
  private async showTogglesMenu(): Promise<void> {
    const origin = this.sessions.active();
    const epoch = origin.generation;
    const isAdvOn = this.sessions.isAdvisorEnabled();

    const items: (vscode.QuickPickItem & { action: string })[] = [
      {
        label: `${isAdvOn ? "$(check) " : "$(circle-outline) "}Advisor`,
        description: isAdvOn === undefined ? "Ask OMP for advisor status" : isAdvOn ? "Enabled — click to disable" : "Disabled — click to enable",
        action: "advisor",
      },
      {
        label: `${this.showThinking ? "$(check) " : "$(circle-outline) "}Thinking Blocks`,
        description: this.showThinking ? "Visible in chat — click to hide" : "Hidden in chat — click to show",
        action: "thinkingVisibility",
      },
      {
        label: `${this.showTerminal ? "$(check) " : "$(circle-outline) "}Terminal / Tool Runs`,
        description: this.showTerminal ? "Visible in chat — click to hide" : "Hidden in chat — click to show",
        action: "terminalVisibility",
      },
      {
        label: "$(fold) Toggle Expand / Collapse All",
        description: "Expand or collapse all thinking & tool cards in active chat",
        action: "toggleCollapse",
      },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: "OMP Chat Toggles",
      placeHolder: "Select a toggle or action",
    });
    if (!picked || this.sessions.active() !== origin || origin.generation !== epoch) return;

    switch (picked.action) {
      case "advisor":
        await origin.toggleAdvisor();
        break;
      case "thinkingVisibility":
        await this.toggleThinkingVisibility();
        break;
      case "terminalVisibility":
        await this.toggleTerminalVisibility();
        break;
      case "toggleCollapse":
        this.toggleCollapseAll();
        break;
    }
  }

  private history(tabId: string) {
    const origin = this.sessions.getSession(tabId);
    return origin && captureHistory(this.sessions, tabId, text => this.draft(tabId, origin.generation, text));
  }

  async historyActions(action: "menu" | "saved" = "menu", tabId = this.sessions.getActiveId()): Promise<void> {
    await this.history(tabId)?.run(action);
  }

  private async showTabContextMenu(tabId: string): Promise<void> {
    const history = this.history(tabId);
    const generation = this.sessions.getSession(tabId)?.generation;
    if (!history) return;
    const items = [
      { label: "Rename session…", action: "rename" }, { label: "History, branches and labels…", action: "menu" },
      { label: "Open full transcript", action: "view" }, { label: "Save as plain text…", action: "export" },
      { label: "Export HTML…", action: "exportHtml" }, { label: "Copy full transcript", action: "copy" },
      { label: "Share privately…", action: "share" }, { label: "Close tab", action: "close" },
    ] as const;
    const p = await vscode.window.showQuickPick(items, { title: this.sessions.getTabTitle(tabId) || "Session actions" });
    if (generation !== this.sessions.getSession(tabId)?.generation) return;
    if (p?.action === "close") await this.sessions.closeTab(tabId);
    else if (p) await history.run(p.action);
  }

  async operatorActions(initial?: "settings" | "skills" | "agents", origin = this.sessions.active()): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error("Trust the workspace to run OMP.");
    const { executable, cwd, scope } = origin.getHistoryCliLaunch();
    await showOperatorActions(executable, cwd, initial, scope);
  }

  async sessionActions(action?: string, args?: string, tabId = this.sessions.getActiveId()): Promise<void> {
    const session = this.sessions.getSession(tabId);
    if (!session) return;
    await session.ensureStarted();
    const generation = session.generation;
    await runSessionAction(session, action, args, async (text, images) => {
      if (this.sessions.getSession(tabId)?.generation !== generation) return;
      this.draft(tabId, generation, text, true);
      for (const image of images ?? []) await this.attachments(session).attachImageBase64({ name: "restored-image", base64: image.data, mimeType: image.mimeType });
    });
  }

  async voiceActions(tabId = this.sessions.getActiveId()): Promise<void> {
    await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
    const session = this.sessions.getSession(tabId);
    if (!session || !vscode.workspace.isTrusted || !this.isOrigin({ tabId, generation: session.generation })) return;
    await session.ensureStarted();
    let voice = this.voices.get(tabId);
    if (!voice) {
      voice = new VoiceController({ tabId, session, visible: () => this.visible && this.sessions.getActiveId() === tabId,
        post: m => this.post(m), insertDraft: (id, gen, text) => this.draft(id, gen, text, true),
        notify: reason => { void vscode.window.showWarningMessage(reason); } });
      this.voices.set(tabId, voice);
    }
    await voice.open();
  }

  private async auth(action: "login" | "logout", tabId: string): Promise<void> {
    const session = this.sessions.getSession(tabId);
    if (!session) return;
    await session.ensureStarted();
    const scope = { tabId, generation: session.generation };
    await this.interactions.auth(tabId, scope.generation, action, () => this.isOrigin(scope));
  }

  private async showMoreMenu(): Promise<void> {
    const tabId = this.sessions.getActiveId();
    const history = this.history(tabId);
    const generation = this.sessions.active().generation;
    const selected = await vscode.window.showQuickPick([
      "Session actions", "History and branches", "Operator actions", "Sign in", "Sign out", "Voice and dictation",
      "Select model", "Context usage", "Display options", "File touch log", "Error log", "Restart session",
    ], { title: "OMP", placeHolder: "Choose a workflow" });
    if (!selected || !this.isOrigin({ tabId, generation })) return;
    switch (selected) {
      case "Session actions": await this.sessionActions(); break;
      case "History and branches": await history?.run("menu"); break;
      case "Operator actions": await this.operatorActions(); break;
      case "Sign in": case "Sign out": await this.auth(selected === "Sign in" ? "login" : "logout", tabId); break;
      case "Voice and dictation": await this.voiceActions(tabId); break;
      case "Select model": await this.sessionActions("model"); break;
      case "Context usage": await this.sessionActions("session-stats"); break;
      case "Display options": await this.showTogglesMenu(); break;
      case "File touch log": showToolFileLog(); break;
      case "Error log": showErrorLog(); break;
      case "Restart session": await this.restart(); break;
    }
  }

  private async searchFiles(msg: SessionScope & { query: string; requestId: number }): Promise<void> {
    this.fileSearch?.cancel();
    const work = this.fileSearch = new vscode.CancellationTokenSource();
    try {
      const files = await this.collectFileSuggestions(msg.query, work.token);
      if (!work.token.isCancellationRequested && this.isOrigin(msg)) this.post({ type: "fileResults", requestId: msg.requestId, files });
    } finally {
      work.dispose();
      if (this.fileSearch === work) this.fileSearch = undefined;
    }
  }

  private async collectFileSuggestions(query: string, token: vscode.CancellationToken): Promise<FileSuggestItem[]> {
    const q = query.trim().toLowerCase();
    const results: FileSuggestItem[] = [];
    // Special @terminal entry — attaches recent integrated-terminal command output.
    if (!q || "terminal".startsWith(q) || "cmd".startsWith(q) || "shell".startsWith(q)) {
      results.push({
        path: "terminal",
        fsPath: "omp-chat://terminal",
        kind: "file",
        label: "Terminal output",
        detail: "Attach recent VS Code terminal / CMD output",
      });
    }

    const seen = new Set<string>();
    const ignoreDirs = new Set([
      "node_modules",
      ".git",
      "dist",
      "out",
      "build",
      ".venv",
      "coverage",
      ".next",
      "target",
    ]);

    const push = (item: FileSuggestItem): void => {
      if (!item.fsPath || seen.has(item.fsPath)) {
        return;
      }
      const hay = `${item.path} ${item.label || ""}`.toLowerCase();
      if (q && !hay.includes(q) && !scorePath(item.path, q)) {
        return;
      }
      seen.add(item.fsPath);
      results.push(item);
    };

    const pushFolder = (relPath: string, fsPath: string, detail = "Folder"): void => {
      const normalized = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
      if (!normalized || normalized === ".") {
        return;
      }
      const parts = normalized.split("/");
      if (parts.some((part) => ignoreDirs.has(part))) {
        return;
      }
      push({
        path: normalized,
        fsPath,
        kind: "folder",
        label: `${normalized}/`,
        detail,
      });
    };

    const active = vscode.window.activeTextEditor?.document;
    if (active && !active.isUntitled && active.uri.scheme === "file") {
      push({
        path: vscode.workspace.asRelativePath(active.uri, false),
        fsPath: active.uri.fsPath,
        kind: "file",
        label: "Current file",
        detail: vscode.workspace.asRelativePath(active.uri, false),
      });
    }

    for (const doc of vscode.workspace.textDocuments) {
      if (doc.isUntitled || doc.uri.scheme !== "file") continue;
      push({
        path: vscode.workspace.asRelativePath(doc.uri, false),
        fsPath: doc.uri.fsPath,
        kind: "file",
        detail: "Open editor",
      });
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      // Top-level workspace roots are always attachable as folders.
      pushFolder(folder.name, folder.uri.fsPath, "Workspace folder");
    }

    try {
      const uris = await vscode.workspace.findFiles(
        "**/*",
        "**/{node_modules,.git,dist,out,build,.venv,coverage,.next,target}/**",
        400,
        token,
      );
      if (token.isCancellationRequested) return [];
      for (const uri of uris) {
        const rel = vscode.workspace.asRelativePath(uri, false);
        push({
          path: rel,
          fsPath: uri.fsPath,
          kind: "file",
        });

        // Derive ancestor folders from each file so @ can select entire directories.
        let parent = vscode.Uri.joinPath(uri, "..");
        for (let depth = 0; depth < 8; depth += 1) {
          const parentFs = parent.fsPath;
          const root = folders.find(
            (folder) =>
              parentFs === folder.uri.fsPath ||
              parentFs.startsWith(folder.uri.fsPath + "/") ||
              parentFs.startsWith(folder.uri.fsPath + "\\"),
          );
          if (!root) {
            break;
          }
          if (parentFs === root.uri.fsPath) {
            pushFolder(root.name, root.uri.fsPath, "Workspace folder");
            break;
          }
          const parentRel = vscode.workspace.asRelativePath(parent, false);
          if (!parentRel || parentRel === rel) {
            break;
          }
          pushFolder(parentRel, parentFs);
          parent = vscode.Uri.joinPath(parent, "..");
        }
      }
    } catch {
      // ignore findFiles failures (e.g. no workspace)
    }

    results.sort((a, b) => {
      const boost = (item: FileSuggestItem): number => {
        if (item.fsPath === "omp-chat://terminal") return 1100;
        if (item.label === "Current file") return 1000;
        if (item.detail === "Open editor") return 500;
        if (item.kind === "folder") {
          const base = item.path.split(/[\\/]/).pop() || item.path;
          if (q && base.toLowerCase() === q) return 280;
          if (q && base.toLowerCase().startsWith(q)) return 180;
          return 40;
        }
        return 0;
      };
      const sa = scorePath(a.path, q) + boost(a);
      const sb = scorePath(b.path, q) + boost(b);
      if (sb !== sa) return sb - sa;
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

    return results.slice(0, 25);
  }

  private async slash(session: SessionManager, tabId: string, text: string, selected?: { name: string; source: string }, streamingBehavior?: "steer" | "followUp"): Promise<void> {
    const generation = session.generation;
    await session.ensureStarted();
    if (!this.isOrigin({ tabId, generation }) || !this.visible) return;
    const route = resolveSlashCommand(text, session.getCommands(), selected, localActions);
    if (selected && route.kind === "unavailable") throw new Error(`/${route.name} is no longer available from the selected source.`);
    if (isShareCommand(text) || (route.kind === "native" && route.command.source === "builtin" && route.command.name === "share")) {
      await this.history(tabId)?.run("share");
      return;
    }
    if (route.kind === "unavailable") throw new Error(`/${route.name} is not available through this OMP connection. Use the OMP terminal for its interactive UI.`);
    if (route.kind === "text" || route.kind === "native") {
      await session.send(route.kind === "native" ? route.text : text, streamingBehavior, route.kind === "native" ? route.command : undefined);
      return;
    }
    const { name, args } = route;
    switch (name) {
      case "new": await this.newChat(); break;
      case "clear": case "tree": case "fork": case "branch": await this.history(tabId)?.run(name, args); break;
      case "rewind": await this.history(tabId)?.run("branch", args); break;
      case "history": case "resume": await this.history(tabId)?.run("saved", args); break;
      case "login": case "logout": await this.auth(name, tabId); break;
      case "live": await this.voiceActions(tabId); break;
      case "stop": session.abort(); break;
      case "restart": await session.restart(); break;
      case "settings": case "skills": case "agents": await this.operatorActions(name, session); break;
      case "hub": case "subagents": await this.sessionActions("subagents", args, tabId); break;
      case "queue":
        if (args.trim()) await session.enqueue(args);
        else await this.sessionActions("queue", undefined, tabId);
        break;
      default: await this.sessionActions(name, args, tabId); break;
    }
  }

  dispose(): void {
    this.fileSearch?.cancel();
    this.interactions.dispose();
    for (const voice of this.voices.values()) voice.dispose();
    this.voices.clear();
    this.pendingDrafts.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

function scorePath(pathValue: string, query: string): number {
  if (!query) {
    return 1;
  }
  const lower = pathValue.toLowerCase();
  const base = lower.split(/[\\/]/).pop() || lower;
  if (base === query) return 300;
  if (base.startsWith(query)) return 200;
  if (base.includes(query)) return 120;
  if (lower.includes(query)) return 60;
  // subsequence match
  let qi = 0;
  for (let i = 0; i < lower.length && qi < query.length; i += 1) {
    if (lower[i] === query[qi]) qi += 1;
  }
  return qi === query.length ? 20 : 0;
}
