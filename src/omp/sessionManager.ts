import { randomUUID } from "crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import * as vscode from "vscode";
import { cleanChatTitle } from "./chatTitle";
import { resolveSlashCommand } from "./commandCatalog";
import { captureCliScope, decodeSessionLease, runOmpCli, type CliScope } from "./cliOperations";
import { OmpRpcClient } from "./rpcClient";
import { LiveTranscript } from "./liveTranscript";
import type {
  Attachment,
  AvailableCommand,
  ChatMessage,
  ContextUsage,
  OmpClientOptions,
  OmpRpcEvent,
  SessionChange,
  SessionModelInfo,
  SessionStatus,
} from "./types";

export interface SessionIdStore {
  get(): string | undefined;
  set(id: string | undefined): void;
}

type QueueName = "steering" | "followUp";
type Queue = { steering: string[]; followUp: string[]; liveSteered: number };
type Image = { type: "image"; data: string; mimeType: string };
type Restored = { text: string; images?: Image[]; richText?: unknown };
type RecordData = Record<string, unknown>;
// The native wire contract specifies these when a pre-19.4.8 host omits the field.
const legacyContinueShortcuts: readonly string[] = [".", "c"];
const emptyQueue = (): Queue => ({ steering: [], followUp: [], liveSteered: 0 });
const asRecord = (v: unknown): RecordData => (v && typeof v === "object" ? (v as RecordData) : {});
const detail = (e: unknown) => (e instanceof Error ? e.message : String(e));
const shareReport = /^(?:Share URL:|Failed to share session:)/m;

export class SessionManager {
  private client?: OmpRpcClient;
  private starting?: Promise<void>;
  private disposed = false;
  private epoch = 0;
  private readonly freshId = randomUUID();
  private cwd: string;
  private launchSnapshot?: {
    executable: string;
    profile?: string;
    extraArgs: string[];
    scope: CliScope;
  };
  private historyEffect = false;
  private admissions = 0;
  private pendingMove?: { cwd?: string };
  private uncertainInput = false;
  private runOpen = false;
  private readonly slashResults = new Set<string>();
  private readonly earlyResults = new Set<string>();
  private lazyFile?: string;
  private checkingJournal = false;
  private sessionId?: string;
  private sessionTitle?: string;
  private titleCandidate = false;
  private sawUser = false;
  private sawReply = false;
  private status: SessionStatus = { state: "stopped" };
  private queue = emptyQueue();
  private continueShortcuts = legacyContinueShortcuts;
  private commands: AvailableCommand[] = [];
  private attachments: Attachment[] = [];
  private contextUsage: ContextUsage | null = null;
  private sessionModel: SessionModelInfo | null = null;
  private approvalMode?: string;
  private requestedApproval?: string;
  private advisorEnabled?: boolean;
  private thinkingLevel?: string;
  private privateShare?: { receive: (text: string) => void; close: () => void };
  private shareUncertain = false;
  private startupNotice?: string;
  private revision = 0;
  private readonly changes = new vscode.EventEmitter<SessionChange>();
  private readonly wire = new vscode.EventEmitter<OmpRpcEvent>();
  readonly onDidChange = this.changes.event;
  readonly onWireEvent = this.wire.event;
  private transcript = new LiveTranscript((change) => this.changes.fire(change));
  private usageDirty = false;

  constructor(
    cwd: () => string,
    private readonly sessionIdStore?: SessionIdStore,
    lazyFile?: string,
  ) {
    this.cwd = cwd();
    this.sessionId = sessionIdStore?.get();
    this.lazyFile = lazyFile;
  }
  get generation(): number {
    return this.epoch;
  }
  getWorkspaceCwdPath(): string {
    return this.cwd;
  }
  getPendingSessionFile(): string | undefined {
    return this.lazyFile;
  }
  private confirmMaterialized(): void {
    const path = this.lazyFile,
      scope = this.epoch;
    if (!path || this.checkingJournal) return;
    this.checkingJournal = true;
    void stat(path)
      .then(
        (file) => {
          if (this.epoch === scope && this.lazyFile === path && file.isFile() && file.size > 0) {
            this.lazyFile = undefined;
            this.sessionIdStore?.set(this.sessionId);
          }
        },
        () => {
          /* Until proven durable, keep its fresh marker. */
        },
      )
      .finally(() => {
        this.checkingJournal = false;
      });
  }
  private captureLaunch() {
    const cfg = vscode.workspace.getConfiguration("ompChatExtend", vscode.Uri.file(this.cwd));
    const profile = cfg.get<string>("profile") || undefined,
      extraArgs = cfg.get<string[]>("extraArgs", []);
    const scope = captureCliScope(this.cwd, { profile, extraArgs });
    const exe = cfg.get<string>("ompPath", "omp") || "omp";
    return {
      executable: !isAbsolute(exe) && /[\\/]/.test(exe) ? resolve(this.cwd, exe) : exe,
      profile,
      extraArgs,
      scope,
    };
  }
  getHistoryCliLaunch(): { executable: string; scope: CliScope; cwd: string } {
    const { executable, scope } = (this.launchSnapshot ??= this.captureLaunch());
    return { executable, scope, cwd: this.cwd };
  }
  async runHistoryEffect<T>(work: () => Promise<T>): Promise<T> {
    this.assertTrusted();
    if (
      this.historyEffect ||
      this.admissions ||
      this.uncertainInput ||
      this.slashResults.size ||
      this.privateShare ||
      this.shareUncertain
    )
      throw new Error("Another OMP input or history action is still pending; target not verified.");
    this.historyEffect = true;
    try {
      return await work();
    } finally {
      this.historyEffect = false;
    }
  }
  getStatus(): SessionStatus {
    return this.status;
  }
  getMessages(): ChatMessage[] {
    return this.transcript.window();
  }
  hasEarlierHistory(): boolean {
    return this.transcript.earlier;
  }
  getToolResult(id: string, toolId: string): unknown {
    const cached = this.transcript.getToolResult(id, toolId);
    if (cached !== undefined || !this.transcript.ownsTool(id, toolId)) return cached;
    return this.hydrateTool(id, toolId);
  }
  private async hydrateTool(id: string, toolId: string): Promise<unknown> {
    if (toolId === `${id}:bash`)
      throw new Error(
        "This shell result is no longer cached. Browse History → Messages to open its native row.",
      );
    const generation = this.epoch;
    let cursor: string | undefined;
    do {
      const page = await this.call<{ messages: unknown[]; nextCursor?: string }>(
        { type: "get_messages_page", limit: 16, ...(cursor ? { cursor } : {}) },
        30000,
      );
      if (this.epoch !== generation || !this.transcript.ownsTool(id, toolId))
        throw new Error("OMP session changed.");
      for (const value of page.messages) {
        const entry = asRecord(value),
          row = entry.type === "message" ? asRecord(entry.message) : entry;
        if ((row.role === "toolResult" || row.role === "tool") && row.toolCallId === toolId)
          return row;
      }
      if (page.nextCursor && (page.nextCursor === cursor || !page.messages.length))
        throw new Error("OMP returned an invalid history cursor.");
      cursor = page.nextCursor;
    } while (cursor);
    throw new Error(
      "No durable result was found on the current branch. Browse History → Messages for the native transcript.",
    );
  }
  getSessionId(): string | undefined {
    return this.sessionId;
  }
  getSessionTitle(): string | undefined {
    return this.sessionTitle;
  }
  getQueue(): Queue {
    return this.queue;
  }
  getCommands(): AvailableCommand[] {
    return this.commands;
  }
  getApprovalMode(): string | undefined {
    return this.approvalMode;
  }
  getAttachments(): Attachment[] {
    return this.attachments;
  }
  getContextUsage(): ContextUsage | null {
    return this.contextUsage;
  }
  getModelLabel(): string {
    return this.sessionModel?.name || this.sessionModel?.id || "Model";
  }
  getThinkingLevel(): string | undefined {
    return this.thinkingLevel;
  }
  isReasoningSupported(): boolean {
    return !this.sessionModel || Boolean(this.sessionModel.reasoning || this.sessionModel.thinking);
  }
  isAdvisorEnabled(): boolean | undefined {
    return this.advisorEnabled;
  }
  async setThinkingLevel(level: string): Promise<void> {
    await this.call({ type: "set_thinking_level", level });
    await this.refreshSessionState();
  }
  async toggleAdvisor(target?: "on" | "off" | "toggle" | "status"): Promise<void> {
    await this.ensureStarted();
    if (!this.commands.some((c) => c.name === "advisor" && c.source === "builtin")) {
      throw new Error("OMP does not advertise its advisor control in this session.");
    }
    // /advisor with no argument is the engine's toggle, not a guess from stale UI.
    await this.call({
      type: "prompt",
      message: target && target !== "toggle" ? `/advisor ${target}` : "/advisor",
    });
  }
  private setStatus(next: SessionStatus): void {
    if (next.detail && next.detail.length > 2048)
      next = { ...next, detail: `${next.detail.slice(0, 2047)}…` };
    if (next.state === this.status.state && next.detail === this.status.detail) return;
    this.status = next;
    this.changes.fire({ type: "status" });
  }
  private assertTrusted(): void {
    if (this.disposed) throw new Error("This chat tab has been closed.");
    if (vscode.workspace.isTrusted !== true)
      throw new Error("Trust this workspace before starting OMP.");
  }
  /** Never starts another process or crosses a restart between admission and response. */
  call<T = RecordData>(command: RecordData, timeoutMs?: number): Promise<T> {
    return this.exchange<T>(command, timeoutMs);
  }
  private async exchange<T = RecordData>(
    command: RecordData,
    timeoutMs?: number,
    share = false,
  ): Promise<T> {
    this.assertTrusted();
    const generation = this.epoch;
    const client = this.client;
    if (!client?.isReady) throw new Error("OMP session is not ready");
    if (
      command.type === "bash" &&
      command.excludeFromContext === true &&
      client.readyInfo?.supportsBashExcludeFromContext !== true
    ) {
      throw new Error("This OMP cannot keep shell output out of model context.");
    }
    if (
      command.type === "set_session_name" ||
      (command.type === "prompt" &&
        typeof command.message === "string" &&
        /^\/rename(?:\s|$)/i.test(command.message.trimStart()))
    ) {
      this.titleCandidate = false;
    }
    const message = typeof command.message === "string" ? command.message.trimStart() : "";
    const input = ["prompt", "steer", "follow_up", "resume", "bash", "abort_and_prompt"].includes(
      String(command.type),
    );
    if (input && !share && /^\/share(?:[\s:]|$)/i.test(message))
      throw new Error("Use Share Session to confirm publication.");
    if (input && !share && this.historyEffect)
      throw new Error("A history operation is in progress.");
    const move = input && /^\/(?:move|cd|wt|worktree)(?:[\s:]|$)/i.test(message);
    if (move && this.pendingMove) throw new Error("Another session move is in progress.");
    const moving = move ? (this.pendingMove = {} as { cwd?: string }) : undefined;
    if (input) this.admissions++;
    try {
      const slash = command.type === "prompt" && message.startsWith("/") && !share;
      let value: T;
      if (slash) {
        // Transport owns opaque IDs. Native local builtins finish *before* their ack;
        // expandable templates/skills are admitted early and owe a correlated terminal.
        const ack = await client.request(command, timeoutMs);
        if (ack.success !== true)
          throw Object.assign(new Error(String(ack.error ?? "OMP refused the command.")), {
            code: ack.code,
          });
        value = ack.data as T;
        if (
          asRecord(value).agentInvoked !== false &&
          this.client === client &&
          this.epoch === generation
        ) {
          if (typeof ack.id === "string") {
            if (!this.earlyResults.delete(ack.id)) this.slashResults.add(ack.id);
          } else this.uncertainInput = true;
        }
      } else value = await client.call<T>(command, timeoutMs);
      if (this.client !== client || this.epoch !== generation)
        throw new Error("OMP session changed.");
      if (moving?.cwd) {
        this.cwd = moving.cwd;
        this.lazyFile = undefined;
        this.sessionIdStore?.set(this.sessionId);
        await this.reloadMessages();
      }
      return value;
    } catch (err) {
      // The engine may still be inside a modal pre-change hook. Its late answer
      // cannot be inferred from a stale state snapshot. Reconnect to the pinned ID.
      if (
        this.client === client &&
        /^Timed out waiting for/.test(detail(err)) &&
        (input ||
          [
            "switch_session",
            "new_session",
            "open_session",
            "fork",
            "branch",
            "clear_context",
            "navigate_tree",
            "handoff",
            "set_label",
            "set_session_name",
            "export_html",
          ].includes(String(command.type)))
      ) {
        const closed = this.disconnect();
        this.setStatus({
          state: "error",
          detail: "OMP did not confirm the operation. Reconnect before continuing.",
        });
        await closed;
      }
      throw err;
    } finally {
      if (input) this.admissions--;
      if (!this.admissions) this.earlyResults.clear();
      if (this.pendingMove === moving) this.pendingMove = undefined;
    }
  }
  sendUiResponse(id: string, answer: RecordData): void {
    this.assertTrusted();
    // Host ExtensionUi owns correlation and validates method-specific answer fields.
    if (!this.client) throw new Error("OMP connection closed");
    this.client.send({ ...answer, type: "extension_ui_response", id });
  }
  ensureStarted(options?: Partial<OmpClientOptions>): Promise<void> {
    if (this.starting) return this.starting;
    if (this.client?.isReady) return Promise.resolve();
    return this.start(options);
  }
  start(options?: Partial<OmpClientOptions>, forkFrom?: string): Promise<void> {
    if (this.starting) return this.starting;
    // A status subscriber may call ensureStarted synchronously inside launch().
    let accept!: () => void, reject!: (err: unknown) => void;
    const pending = (this.starting = new Promise<void>((ok, fail) => {
      accept = ok;
      reject = fail;
    }));
    void this.launch(options ?? {}, forkFrom).then(
      () => {
        this.starting = undefined;
        accept();
      },
      (err) => {
        this.starting = undefined;
        if (!this.disposed) this.setStatus({ state: "error", detail: detail(err) });
        reject(err);
      },
    );
    return pending;
  }
  restart(options?: Partial<OmpClientOptions>): Promise<void> {
    return this.start(options);
  }
  private async launch(overrides: Partial<OmpClientOptions>, forkFrom?: string): Promise<void> {
    if (this.client) this.launchSnapshot = undefined; // an explicit restart adopts current settings
    this.assertTrusted();
    const closing = this.disconnect(); // closes the old scope synchronously
    this.epoch++;
    this.setStatus({ state: "starting", detail: "Launching OMP…" });
    await closing;
    this.assertTrusted();
    const cfg = vscode.workspace.getConfiguration("ompChatExtend", vscode.Uri.file(this.cwd));
    let resume = forkFrom ? undefined : (overrides.resumeSessionId ?? this.sessionId);
    const leaseTarget = resume;
    let freshId: string = this.freshId;
    if (resume && this.lazyFile && !forkFrom) {
      try {
        await stat(this.lazyFile);
        this.lazyFile = undefined;
      } catch (err) {
        if (asRecord(err).code !== "ENOENT") throw err;
        freshId = resume;
        resume = undefined;
      }
    }
    const launch = (this.launchSnapshot ??= this.captureLaunch());
    const options: OmpClientOptions = {
      ...overrides,
      ompPath: launch.executable,
      cwd: this.cwd,
      profile: launch.profile,
      workspaceTrusted: true,
      extraArgs: launch.extraArgs,
      model: overrides.model ?? (resume ? undefined : cfg.get<string>("model") || undefined),
      thinking:
        overrides.thinking ?? (resume ? undefined : cfg.get<string>("thinking") || undefined),
      approvalMode:
        overrides.approvalMode ??
        this.requestedApproval ??
        (cfg.get<string>("approvalMode") || undefined),
      autoApprove: cfg.get<boolean>("autoApprove", false),
      continueLastSession: false,
      resumeSessionId: resume,
      freshSessionId: resume ? undefined : freshId,
    };
    if (options.autoApprove && options.approvalMode && options.approvalMode !== "yolo") {
      const message =
        "Conflicting approval settings: disable Auto Approve or choose yolo before starting OMP.";
      this.setStatus({ state: "error", detail: message });
      throw new Error(message);
    }
    if (leaseTarget) {
      // Probe before opening: some OMP backends otherwise fork a leased target.
      try {
        const { stdout } = await runOmpCli(
          options.ompPath,
          ["session", "lease", "--json", "--", leaseTarget],
          this.cwd,
          undefined,
          launch.scope,
        );
        this.assertTrusted();
        const lease = decodeSessionLease(JSON.parse(stdout));
        if (lease.held.includes(leaseTarget) || lease.unknown.includes(leaseTarget)) {
          const reason = lease.held.includes(leaseTarget)
            ? "The saved OMP session is open elsewhere."
            : "Ownership of the saved OMP session could not be verified.";
          const choice = await vscode.window.showWarningMessage(
            `${reason} Open a separate fork instead?`,
            { modal: true },
            "Fork session",
          );
          this.assertTrusted();
          if (choice !== "Fork session") throw new Error(reason);
          forkFrom = leaseTarget;
        }
      } catch (err) {
        if (!this.disposed) this.setStatus({ state: "error", detail: detail(err) });
        throw err;
      }
    }
    if (forkFrom) {
      options.forkSessionId = forkFrom;
      options.resumeSessionId = undefined;
      options.freshSessionId = randomUUID();
    }
    const client = new OmpRpcClient(options);
    this.client = client;
    this.commands = [];
    this.queue = emptyQueue();
    this.transcript.replace([]);
    this.startupNotice = undefined;
    this.titleCandidate = !resume && cfg.get<boolean>("autoTitle", true);
    this.sawUser = this.sawReply = false;
    this.approvalMode = undefined;
    this.advisorEnabled = undefined;
    this.sessionModel = null;
    this.contextUsage = null;
    this.thinkingLevel = undefined;
    this.changes.fire({ type: "reset" });
    client.on("event", (event) => {
      if (this.client === client) this.handleEvent(event);
    });
    client.on("error", (err) => {
      if (this.client === client) this.setStatus({ state: "error", detail: detail(err) });
    });
    client.on("exit", (code, cause?: Error) => {
      if (this.client !== client) return;
      this.closed();
      this.setStatus({
        state: "error",
        detail: this.startupNotice ?? cause?.message ?? `OMP exited (code ${code ?? "unknown"})`,
      });
    });
    try {
      await client.start();
      if (this.client !== client) throw new Error("OMP connection closed during startup.");
      await this.call({ type: "set_ask_dialog", enabled: true });
      await this.refreshSessionState(options.resumeSessionId ?? options.freshSessionId);
      this.approvalMode ??= options.autoApprove ? "yolo" : options.approvalMode;
      this.requestedApproval = options.approvalMode;
      const prior = this.commands;
      const { commands } = await this.call<{ commands: AvailableCommand[] }>({
        type: "get_available_commands",
      });
      if (this.commands === prior) {
        this.commands = commands;
        this.changes.fire({ type: "commands" });
      }
      if (resume || forkFrom) await this.restoreTail();
      if (this.startupNotice) this.setStatus({ state: "error", detail: this.startupNotice });
      this.changes.fire({ type: "config" });
    } catch (err) {
      if (this.client === client) await this.disconnect();
      if (!this.disposed)
        this.setStatus({ state: "error", detail: this.startupNotice ?? detail(err) });
      throw new Error(this.startupNotice ?? detail(err));
    }
  }
  private closed(): void {
    this.wire.fire({ type: "connection_closed" });
    this.client = undefined;
    this.epoch++;
    this.privateShare?.close();
    this.uncertainInput = false;
    this.earlyResults.clear();
    this.slashResults.clear();
    this.privateShare = undefined;
    this.shareUncertain = false;
  }
  private async disconnect(): Promise<void> {
    const client = this.client;
    if (client) {
      this.closed();
      await client.dispose();
    }
  }
  addAttachment(attachment: Omit<Attachment, "id"> & { id?: string }): Attachment {
    const next: Attachment = {
      id: attachment.id ?? randomUUID(),
      kind: attachment.kind ?? (attachment.content ? "text" : "file"),
      label: attachment.label,
      fsPath: attachment.fsPath,
      path: attachment.path,
      language: attachment.language,
      content: attachment.content,
      mimeType: attachment.mimeType,
      previewDataUrl: attachment.previewDataUrl,
      size: attachment.size,
    };
    this.attachments = [
      ...this.attachments.filter((a) => {
        if (next.fsPath && a.fsPath) {
          return a.fsPath !== next.fsPath;
        }
        if (next.path && a.path && next.kind === a.kind) {
          return a.path !== next.path;
        }
        return a.id !== next.id;
      }),
      next,
    ];
    this.changes.fire({ type: "attachments" });
    return next;
  }

  removeAttachment(id: string): void {
    this.attachments = this.attachments.filter((a) => a.id !== id);
    this.changes.fire({ type: "attachments" });
  }

  clearAttachments(): void {
    this.attachments = [];
    this.changes.fire({ type: "attachments" });
  }

  private composePrompt(userText: string): string {
    if (this.attachments.length === 0) {
      return userText;
    }

    const mentions: string[] = [];
    const blocks: string[] = [];

    for (const att of this.attachments) {
      // Selections / inline text must stay embedded; @path would attach the whole file.
      if (
        (att.kind === "selection" || att.kind === "text") &&
        att.content != null &&
        att.content !== ""
      ) {
        const fence = att.language || "";
        const header = att.path ? `File: ${att.path}` : att.label;
        blocks.push(`${header}\n\`\`\`${fence}\n${att.content}\n\`\`\``);
        continue;
      }

      // Prefer omp @path file mentions for real filesystem paths (files, folders, images).
      if (att.fsPath) {
        mentions.push(`@${att.fsPath}`);
        continue;
      }

      if (att.content != null && att.content !== "") {
        const fence = att.language || "";
        const header = att.path ? `File: ${att.path}` : att.label;
        blocks.push(`${header}\n\`\`\`${fence}\n${att.content}\n\`\`\``);
      } else if (att.path) {
        mentions.push(`@${att.path}`);
      }
    }

    const parts: string[] = [];
    if (userText) {
      parts.push(userText);
    }
    if (mentions.length) {
      // Trailing mentions keep the user text readable while still triggering omp fileMention.
      parts.push(mentions.join(" "));
    }
    if (blocks.length) {
      parts.push(blocks.join("\n\n"));
    }
    return parts.join("\n\n");
  }

  private parseContextUsage(raw: unknown, fallbackWindow?: number): ContextUsage | null {
    if (!raw || typeof raw !== "object") {
      if (fallbackWindow && fallbackWindow > 0) {
        return { tokens: 0, contextWindow: fallbackWindow, percent: 0 };
      }
      return null;
    }
    const obj = raw as Record<string, unknown>;
    const tokens = Number(obj.tokens ?? obj.used ?? obj.totalTokens ?? 0);
    const contextWindow = Number(obj.contextWindow ?? obj.window ?? fallbackWindow ?? 0);
    let percent = Number(obj.percent ?? obj.percentage ?? NaN);
    if (!Number.isFinite(percent)) {
      percent = contextWindow > 0 ? (tokens / contextWindow) * 100 : 0;
    }
    // omp reports percent already on a 0-100 scale (e.g. 0.0085).
    return {
      tokens: Number.isFinite(tokens) ? tokens : 0,
      contextWindow: Number.isFinite(contextWindow) ? contextWindow : 0,
      percent: Number.isFinite(percent) ? percent : 0,
    };
  }

  send(
    text: string,
    streamingBehavior?: "steer" | "followUp",
    selected?: Pick<AvailableCommand, "name" | "source">,
  ): Promise<void> {
    return this.submit("prompt", text, streamingBehavior, selected);
  }
  enqueue(text: string): Promise<void> {
    return this.submit("follow_up", text);
  }
  private async submit(
    type: "prompt" | "follow_up",
    text: string,
    streamingBehavior?: "steer" | "followUp",
    selected?: Pick<AvailableCommand, "name" | "source">,
  ): Promise<void> {
    if (!text.trim() && !this.attachments.length) return;
    const starting = this.ensureStarted();
    const origin = this.generation;
    await starting;
    if (this.generation !== origin) throw new Error("OMP session changed.");
    if (
      type === "prompt" &&
      streamingBehavior !== "followUp" &&
      !selected &&
      !this.attachments.length &&
      this.continueShortcuts.includes(text)
    ) {
      await this.call({ type: "resume" });
      return;
    }
    if (type === "prompt" && /^\/share(?:[\s:]|$)/i.test(text.trimStart()))
      throw new Error("Use Share Session to confirm publication.");
    if (type === "prompt" && text.startsWith("!")) {
      const privateOutput = text.startsWith("!!");
      const command = text.slice(privateOutput ? 2 : 1).trimStart();
      if (!command.trim()) return;
      const reply = await this.bash(command, privateOutput);
      this.transcript.shell(command, reply, privateOutput);
      return;
    }
    const attached = this.attachments;
    const message = this.composePrompt(text);
    const cmd: RecordData = { type, message };
    // Admission and the local agent_start notification can race. Specify the
    // behavior even while idle; only OMP knows whether this input needs queuing.
    if (type === "prompt") cmd.streamingBehavior = streamingBehavior ?? "followUp";
    // Diskless clipboard images must be sent as actual OMP ImageContent, not @fake-path.
    const images = attached.flatMap((a) => {
      if (a.kind !== "image" || a.fsPath || !a.previewDataUrl) return [];
      const comma = a.previewDataUrl.indexOf(",");
      if (comma < 0 || !a.previewDataUrl.slice(0, comma).endsWith(";base64")) return [];
      return [
        {
          type: "image",
          mimeType: a.mimeType ?? a.previewDataUrl.slice(5, comma - 7),
          data: a.previewDataUrl.slice(comma + 1),
        },
      ];
    });
    if (images.length) cmd.images = images;
    if (selected) {
      const route = resolveSlashCommand(message, this.commands, selected);
      if (route.kind !== "native")
        throw new Error("The selected command is no longer available in this session.");
      cmd.message = route.text;
    }
    const result = await this.call<{ agentInvoked?: boolean } | undefined>(cmd, 60_000);
    if (attached.length) {
      this.attachments = this.attachments.filter((a) => !attached.includes(a));
      this.changes.fire({ type: "attachments" });
    }
    if (
      result?.agentInvoked === false &&
      this.status.state !== "busy" &&
      this.status.state !== "error"
    )
      this.setStatus({ state: "ready", detail: "Command completed" });
  }
  bash(command: string, excludeFromContext = false): Promise<RecordData> {
    return this.call({ type: "bash", command, excludeFromContext }, 300_000);
  }
  steer(message: string): Promise<unknown> {
    return this.call({ type: "steer", message });
  }
  followUp(message: string): Promise<unknown> {
    return this.call({ type: "follow_up", message });
  }
  abort(): Promise<unknown> {
    return this.call({ type: "abort" });
  }
  abortAndRestoreQueue(): Promise<{
    steering: Restored[];
    followUp: Restored[];
    imagesDropped?: true;
    truncated?: true;
  }> {
    return this.call({ type: "abort_and_restore_queue" });
  }
  abortAndDeliverQueue(): Promise<{ aborted: boolean }> {
    return this.call({ type: "abort_and_deliver_queue" });
  }
  async removeQueued(
    queue: QueueName,
    index: number,
    expectedText?: string,
  ): Promise<{ removed: boolean; images?: Image[]; imagesDropped?: boolean }> {
    const message = this.queue[queue][index];
    const start = queue === "steering" ? this.queue.liveSteered : 0;
    if (
      typeof message !== "string" ||
      (expectedText !== undefined && expectedText !== message) ||
      this.queue[queue].indexOf(message, start) !== index
    )
      return { removed: false };
    return this.call({ type: "remove_queued_message", queue, message });
  }
  async promoteQueued(index: number, expectedText?: string): Promise<boolean> {
    const message = this.queue.followUp[index];
    if (
      typeof message !== "string" ||
      (expectedText !== undefined && expectedText !== message) ||
      this.queue.followUp.indexOf(message) !== index
    )
      return false;
    return (await this.call<{ promoted: boolean }>({ type: "promote_queued_message", message }))
      .promoted;
  }
  /** No output ID exists for this builtin. An ambiguous upload must not be retried. */
  async runPrivateShare(): Promise<string> {
    if (
      this.status.state !== "ready" ||
      this.shareUncertain ||
      this.privateShare ||
      !this.commands.some((c) => c.name === "share" && c.source === "builtin")
    )
      throw new Error("Private share is not available for this session.");
    let timer: NodeJS.Timeout | undefined;
    const client = this.client;
    let received = false;
    const report = new Promise<string>((resolve, reject) => {
      const close = () => reject(new Error("Private share result is unavailable."));
      this.privateShare = {
        receive: (text) => {
          received = true;
          resolve(text);
        },
        close,
      };
      timer = setTimeout(close, 60_000);
    });
    try {
      const [text] = await Promise.all([
        report,
        this.exchange({ type: "prompt", message: "/share" }, 60_000, true),
      ]);
      return text;
    } catch {
      if (this.client === client && !received) this.shareUncertain = true;
      throw new Error(
        "Private share result is unavailable. Check the destination before sharing again.",
      );
    } finally {
      clearTimeout(timer);
      if (this.client === client) this.privateShare = undefined;
    }
  }
  private setQueue(raw: unknown): void {
    const q = asRecord(raw);
    if (!Array.isArray(q.steering) || !Array.isArray(q.followUp)) return;
    this.queue = {
      steering: q.steering,
      followUp: q.followUp,
      liveSteered: typeof q.liveSteered === "number" ? q.liveSteered : 0,
    };
    this.changes.fire({ type: "queue" });
  }
  private applyModel(raw: unknown): void {
    const m = asRecord(raw);
    if (typeof m.id !== "string") return;
    this.sessionModel = {
      id: m.id,
      name: typeof m.name === "string" ? m.name : m.id,
      provider: typeof m.provider === "string" ? m.provider : undefined,
      contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
      reasoning: m.reasoning === true,
      thinking: m.thinking,
    };
  }
  private applyContinueShortcuts(state: RecordData): void {
    this.continueShortcuts = Array.isArray(state.continueShortcuts)
      ? state.continueShortcuts
      : legacyContinueShortcuts;
  }
  async refreshSessionState(expectedId?: string, rebinding = false): Promise<void> {
    const state = await this.call({ type: "get_state" });
    if (
      typeof state.sessionId !== "string" ||
      !state.sessionId ||
      (expectedId && state.sessionId !== expectedId)
    )
      throw new Error("OMP did not open the requested session ID.");
    this.applyContinueShortcuts(state);
    const changedId = !!this.sessionId && this.sessionId !== state.sessionId;
    const changedCwd =
      typeof state.cwd === "string" && isAbsolute(state.cwd) && state.cwd !== this.cwd;
    if (changedCwd) this.cwd = state.cwd as string;
    const rebound = (changedId || changedCwd) && !rebinding && !expectedId;
    if (rebound) this.invalidateTarget();
    const previousLazy = this.lazyFile;
    const lazy =
      expectedId &&
      (!this.sessionId || this.lazyFile) &&
      typeof state.sessionFile === "string" &&
      isAbsolute(state.sessionFile) &&
      !state.messageCount
        ? state.sessionFile
        : undefined;
    if (lazy) this.lazyFile = lazy;
    else if (changedId) this.lazyFile = undefined;
    if (this.sessionId !== state.sessionId) {
      if (this.sessionId) {
        this.titleCandidate = false;
        this.sawUser = this.sawReply = false;
        this.attachments = [];
        this.changes.fire({ type: "attachments" });
      }
      this.sessionId = state.sessionId;
    }
    if (
      this.sessionIdStore?.get() !== state.sessionId ||
      changedCwd ||
      this.lazyFile !== previousLazy
    )
      this.sessionIdStore?.set(state.sessionId);
    // A restored or pre-populated session is not awaiting its first turn.
    if (expectedId && typeof state.messageCount === "number" && state.messageCount > 0)
      this.titleCandidate = false;
    const title =
      typeof state.sessionName === "string" ? cleanChatTitle(state.sessionName) : undefined;
    if (title !== this.sessionTitle) {
      this.sessionTitle = title;
      this.changes.fire({ type: "tabs" });
    }
    this.setQueue(state.queuedMessages);
    if (typeof state.approvalMode === "string") this.approvalMode = state.approvalMode;
    this.thinkingLevel =
      typeof state.configuredThinkingLevel === "string"
        ? state.configuredThinkingLevel
        : typeof state.thinkingLevel === "string"
          ? state.thinkingLevel
          : undefined;
    this.applyModel(state.model);
    this.contextUsage = this.parseContextUsage(
      state.contextUsage,
      this.sessionModel?.contextWindow,
    );
    this.runOpen = state.isStreaming === true;
    if (state.isStreaming || state.isCompacting)
      this.setStatus({ state: "busy", detail: state.isCompacting ? "Compacting…" : "Generating…" });
    else if (state.isSettled === false)
      this.setStatus({ state: "busy", detail: "Waiting for background work" });
    else if (this.status.state !== "error" || expectedId)
      this.setStatus({ state: "ready", detail: "Settled" });
    this.changes.fire({ type: "config" });
    if (rebound) await this.restoreTail();
  }
  private invalidateTarget(): void {
    // A branch/switch can retain this pipe while replacing its journal or active leaf.
    // Drop the previous scope before new answers, drafts or audio can reach that target.
    this.wire.fire({ type: "connection_closed" });
    this.epoch++;
    this.privateShare?.close();
    this.privateShare = undefined;
    this.transcript.replace([]);
    this.attachments = [];
    this.runOpen = false;
    this.titleCandidate = false;
    this.sawUser = this.sawReply = false;
    this.usageDirty = false;
    this.uncertainInput = false;
    this.earlyResults.clear();
    this.slashResults.clear();
    this.queue = emptyQueue();
    this.advisorEnabled = undefined;
    this.changes.fire({ type: "reset" });
  }
  async reloadMessages(): Promise<void> {
    this.invalidateTarget();
    const binding = this.epoch;
    await this.refreshSessionState(undefined, true);
    if (binding !== this.epoch) throw new Error("OMP session changed.");
    await this.restoreTail();
  }
  private async restoreTail(): Promise<void> {
    const generation = this.epoch,
      revision = this.revision;
    const tail = new LiveTranscript((change) => this.changes.fire(change));
    let cursor: string | undefined,
      loaded = 0;
    try {
      do {
        if (this.status.state === "busy") throw new Error("OMP is running");
        const page = await this.call<{
          messages: unknown[];
          nextCursor?: string;
          totalMessages: number;
        }>({
          type: "get_messages_page",
          limit: 80,
          ...(cursor ? { cursor } : {}),
        });
        if (generation !== this.epoch) throw new Error("OMP session changed.");
        if (revision !== this.revision) throw new Error("Live messages changed during restoration");
        tail.appendHistoryPage(page.messages);
        loaded += page.messages.length;
        if (
          page.nextCursor &&
          (page.nextCursor === cursor || !page.messages.length || loaded >= page.totalMessages)
        ) {
          throw new Error("OMP returned an invalid history cursor");
        }
        cursor = page.nextCursor;
        if (cursor)
          this.setStatus({
            state: "starting",
            detail: `Loading session history: ${loaded} of ${page.totalMessages}`,
          });
      } while (cursor);
      this.transcript = tail;
      this.revision++;
      this.changes.fire({ type: "reset" });
      if (this.status.state === "starting") this.setStatus({ state: "ready", detail: "Settled" });
    } catch (err) {
      if (generation !== this.epoch) throw err;
      this.transcript.earlier = true;
      const reason =
        asRecord(err).code === "stale_cursor" ? "the OMP cursor is stale" : detail(err);
      const message = `Session history was not restored: ${reason}. Browse history when the session is idle.`;
      if (this.status.state === "starting") this.setStatus({ state: "ready", detail: message });
      this.wire.fire({ type: "notice", level: "warning", message });
      this.changes.fire({ type: "reset" });
    }
  }
  private refreshUsage(): void {
    if (!this.usageDirty) return;
    this.usageDirty = false;
    void this.call({ type: "get_state" })
      .then((state) => {
        if (state.sessionId && state.sessionId !== this.sessionId)
          return this.refreshSessionState();
        this.applyContinueShortcuts(state);
        this.applyModel(state.model);
        this.contextUsage = this.parseContextUsage(
          state.contextUsage,
          this.sessionModel?.contextWindow,
        );
        this.changes.fire({ type: "config" });
      })
      .catch(() => undefined);
  }
  private handleEvent(event: OmpRpcEvent): void {
    if (event.type === "command_output" && typeof event.text === "string") {
      if (shareReport.test(event.text)) {
        this.privateShare?.receive(event.text);
        this.shareUncertain = false;
        return;
      }
      if (this.privateShare || this.shareUncertain) return;
    }
    if (event.type === "message_end" && asRecord(event.message).role === "assistant")
      this.usageDirty = true;
    const binding = this.generation;
    this.wire.fire(event);
    if (this.generation !== binding) return;
    const raw = asRecord(event.message),
      details = asRecord(raw.details);
    if (
      this.pendingMove &&
      event.type === "message_end" &&
      raw.role === "custom" &&
      raw.customType === "session-move" &&
      details.fromCwd === this.cwd &&
      typeof details.cwd === "string" &&
      isAbsolute(details.cwd)
    )
      this.pendingMove.cwd = details.cwd;
    if (
      this.lazyFile &&
      ((event.type === "message_end" && (raw.role === "user" || raw.role === "assistant")) ||
        (event.type === "session_info_update" && event.sessionId === this.sessionId && event.title))
    ) {
      this.confirmMaterialized();
    }
    if (this.titleCandidate && event.type === "message_end") {
      const { role, stopReason } = asRecord(event.message);
      if (role === "user") this.sawUser = true;
      if (
        role === "assistant" &&
        this.sawUser &&
        stopReason !== "aborted" &&
        stopReason !== "error"
      )
        this.sawReply = true;
    }
    switch (event.type) {
      case "queue_update":
        this.setQueue(event);
        break;
      case "available_commands_update":
        if (Array.isArray(event.commands)) {
          this.commands = event.commands;
          this.changes.fire({ type: "commands" });
        }
        break;
      case "agent_start":
      case "turn_start":
        this.runOpen = true;
        this.revision++;
        this.setStatus({ state: "busy", detail: "Generating…" });
        break;
      case "agent_end":
        this.runOpen = false;
        // Ending one run is not settling the session, nor permission to replay queued input.
        if (this.status.state !== "error")
          this.setStatus({
            state: "busy",
            detail:
              event.awaitingAsyncWork || event.isTerminal === false
                ? "Waiting for background work"
                : "Waiting for settlement",
          });
        break;
      case "session_settled":
        this.runOpen = false;
        this.uncertainInput = false;
        if (this.status.state !== "error") this.setStatus({ state: "ready", detail: "Settled" });
        this.maybeAutoTitle();
        this.refreshUsage();
        break;
      case "prompt_result":
        if (
          typeof event.id === "string" &&
          !this.slashResults.delete(event.id) &&
          this.admissions
        ) {
          if (this.earlyResults.size >= 128)
            this.earlyResults.delete(this.earlyResults.keys().next().value!);
          this.earlyResults.add(event.id);
        }
        if (event.sessionSettled === true) this.uncertainInput = false;
        // A successful local slash command is not the end of another prompt's reply.
        if (
          event.agentInvoked === false &&
          event.status !== "error" &&
          (this.runOpen || this.transcript.hasOpenReply())
        )
          break;
        if (event.status === "error") {
          const message = String(asRecord(event.error).message ?? "Prompt failed").slice(0, 2048);
          this.wire.fire({ type: "notice", level: "error", message });
          this.setStatus({
            state: event.sessionSettled === false ? "busy" : "ready",
            detail: message,
          });
        } else if (event.sessionSettled === false)
          this.setStatus({ state: "busy", detail: "Waiting for background work" });
        else if (event.sessionSettled === true)
          this.setStatus({
            state: "ready",
            detail:
              event.agentInvoked === false
                ? "Command completed"
                : event.status === "aborted"
                  ? "Stopped"
                  : "Settled",
          });
        if (
          event.status === "completed" &&
          event.sessionSettled === true &&
          event.agentInvoked === true
        )
          this.maybeAutoTitle();
        if (event.sessionSettled === true) this.refreshUsage();
        break;
      case "prompt_error":
      case "error":
        this.setStatus({
          state: "error",
          detail: String(
            asRecord(event.error).message ?? event.error ?? event.message ?? "OMP error",
          ),
        });
        break;
      case "notice":
        if (event.source === "session-model-restore") {
          this.startupNotice = String(event.message ?? "The saved model could not be restored.");
          this.setStatus({ state: "error", detail: this.startupNotice });
        }
        break;
      case "session_info_update":
        if (
          this.sessionId &&
          typeof event.sessionId === "string" &&
          event.sessionId !== this.sessionId &&
          !this.historyEffect &&
          !this.pendingMove
        ) {
          this.admissions++;
          void this.refreshSessionState()
            .catch(() => {
              this.uncertainInput = true;
            })
            .finally(() => this.admissions--);
          break;
        }
        if (
          (!this.sessionId || event.sessionId === this.sessionId) &&
          typeof event.title === "string"
        ) {
          this.sessionTitle = cleanChatTitle(event.title);
          this.changes.fire({ type: "tabs" });
        }
        break;
      case "model_changed":
        this.usageDirty = true;
        this.refreshUsage();
        break;
      case "config_update":
      case "thinking_level_changed":
        this.applyModel(event.model);
        if (typeof event.configured === "string") this.thinkingLevel = event.configured;
        else if (typeof event.thinkingLevel === "string") this.thinkingLevel = event.thinkingLevel;
        this.changes.fire({ type: "config" });
        break;
      case "command_output": {
        const text = typeof event.text === "string" ? event.text : "";
        const setting = /^Advisor (?:setting (?:is )?|is )?(enabled|disabled)\b/i.exec(text);
        if (setting) {
          this.advisorEnabled = setting[1].toLowerCase() === "enabled";
          this.changes.fire({ type: "config" });
        }
        break;
      }
      case "message_start":
      case "message_end":
      case "message_update":
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.revision++;
        this.transcript.accept(event);
        break;
    }
  }
  private maybeAutoTitle(): void {
    if (!this.titleCandidate || !this.sawUser || !this.sawReply || this.status.state !== "ready")
      return;
    this.titleCandidate = false;
    if (
      this.sessionTitle ||
      !this.commands.some((cmd) => cmd.name === "rename" && cmd.source === "builtin")
    )
      return;
    // The native builtin owns metering, title revision and cancellation on rename/switch.
    // It pushes session_info_update when persistence succeeds; no host-side polling.
    void this.call({ type: "prompt", message: "/rename" }).catch(() => undefined);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
    this.setStatus({ state: "stopped" });
    this.changes.dispose();
    this.wire.dispose();
  }
}
