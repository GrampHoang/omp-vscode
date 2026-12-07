import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import { EventEmitter } from "events";
import { randomUUID } from "node:crypto";
import { RpcFrames } from "./rpcFrames";
import type { AssistantMessageEvent, OmpClientOptions, OmpRpcEvent } from "./types";

export interface OmpRpcClientEvents {
  ready: [];
  event: [OmpRpcEvent];
  messageUpdate: [AssistantMessageEvent];
  thinkingLevelChanged: [string];
  commandOutput: [string];
  stderr: [string];
  exit: [number | null, Error?];
  error: [Error];
}

interface PendingRequest {
  command: string;
  resolve: (event: OmpRpcEvent) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// These tokens change launch kind or select a different session/workspace. The tab,
// not free-form extraArgs, owns them. Native --profile/--config remain configurable.
const managedFlags: Record<string, true> = {
  "--": true, "--mode": true, "--cwd": true, "--alias": true, "--resume": true, "-r": true,
  "--restore": true, "--session": true, "--session-id": true, "--session-dir": true, "--continue": true,
  "-c": true, "--fork": true, "--from-claude": true, "--from-codex": true, "--no-session": true,
  "--goal": true, "--print": true, "-p": true, "--export": true, "--no-ui": true,
  "--help": true, "-h": true, "--version": true, "-v": true,
  "--approval-mode": true, "--auto-approve": true, "--yolo": true, "-y": true,
};

// v19.4.7 launch string/list setters (managed selectors excluded). Unknown extension
// options may be booleans: a separate unclassified value could become an initial prompt.
const valueFlags = new Set(
  ("--provider --model --smol --slow --plan --preset --prewalk-into --plan-yolo-into --api-key " +
   "--system-prompt --system-prompt-template --append-system-prompt --agent-name --provider-session-id " +
   "--prompt-cache-key --config --add-dir --hook --skill --extension -e --trusted-extension --plugin-dir " +
   "--max-time --warn-cost --max-cost --service-tier --spinner-interval --max-fps --motion --prepaint " +
   "--models --tools --thinking --skills --only-mcp --profile").split(" "),
);

function appendLaunchOptions(argv: string[], extra: readonly string[]): void {
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i];
    if (!token.startsWith("-") || token === "-") {
      throw new Error("Positional commands, files and prompts are not permitted in extraArgs; use --option=value for extension options");
    }
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = equals === -1 ? token : token.slice(0, equals);
    if (Object.hasOwn(managedFlags, flag)) throw new Error(`${flag} cannot be used in extraArgs for a managed OMP session`);
    const next = extra[i + 1];
    if (equals >= 0 || !valueFlags.has(flag) || (flag === "--plan" && (next === undefined || next.startsWith("-")))) {
      argv.push(token);
      continue;
    }
    const value = extra[++i];
    if (value === undefined || ((flag === "--profile" || flag === "--preset") && (!value || value.startsWith("-")))) {
      throw new Error(`Missing or invalid value for ${flag} in extraArgs`);
    }
    // Keep even flag-looking literals attached to the option across OMP's bootstrap
    // and extension-aware reparse. If shadowed by a boolean, an inline value is dropped,
    // never reinterpreted as another flag or a message.
    argv.push(`${flag === "-e" ? "--extension" : flag}=${value}`);
  }
}

function result<T>(response: OmpRpcEvent): T {
  if (response.success !== true) {
    throw Object.assign(new Error(String(response.error ?? `${response.command} failed`)), { code: response.code });
  }
  return response.data as T;
}

interface QueuedWrite {
  line: string;
  bytes: number;
  requestId?: string;
  next?: QueuedWrite;
}

export interface MessagesPage {
  messages: unknown[];
  totalMessages: number;
  nextCursor?: string;
}

export class OmpRpcClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private starting?: Promise<void>;
  private closed?: Promise<void>;
  private finishClose?: (code: number | null) => void;
  private closing = false;
  private failure?: Error;
  private startupStderr = "";
  private ready = false;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly frames = new RpcFrames();
  private blocked = false;
  private head?: QueuedWrite;
  private tail?: QueuedWrite;
  private queuedBytes = 0;
  readyInfo?: OmpRpcEvent;
  deltaProjection = false;

  constructor(private readonly options: OmpClientOptions) {
    super();
  }

  get isReady(): boolean {
    return this.ready;
  }

  get isRunning(): boolean {
    return Boolean(this.proc && !this.closing);
  }

  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error("OMP RPC client has closed"));
    return this.starting ??= this.launch().catch(async (err: Error) => {
      await this.dispose();
      throw err;
    });
  }

  private async launch(): Promise<void> {
    if (this.options.workspaceTrusted !== true) throw new Error("OMP cannot start in an untrusted workspace");
    const args = ["launch", "--mode", "rpc-ui", "--cwd", this.options.cwd];
    if (this.options.profile) args.push("--profile", this.options.profile);
    if (this.options.model) {
      args.push("--model", this.options.model);
    }
    if (this.options.thinking) {
      args.push("--thinking", this.options.thinking);
    }
    if (this.options.approvalMode) {
      args.push("--approval-mode", this.options.approvalMode);
    }
    if (this.options.autoApprove) {
      args.push("--auto-approve");
    }
    if (this.options.forkSessionId) {
      const { freshSessionId, resumeSessionId, continueLastSession, forkSessionId } = this.options;
      if (!freshSessionId || freshSessionId === forkSessionId || resumeSessionId || continueLastSession) {
        throw new Error("Fork requires a distinct fresh session ID and cannot be combined with resume or continue");
      }
      args.push("--fork", forkSessionId, "--session-id", freshSessionId);
    } else if (this.options.resumeSessionId) {
      args.push("--resume", this.options.resumeSessionId);
    } else if (this.options.freshSessionId) {
      args.push("--session-id", this.options.freshSessionId);
    } else if (this.options.continueLastSession) {
      args.push("--continue");
    }
    if (this.options.extraArgs) appendLaunchOptions(args, this.options.extraArgs);

    // OMP pushes session and extension title changes only when the host opts in.
    const env = {
      ...process.env,
      PI_RPC_EMIT_TITLE: "1",
    };

    const proc = this.proc = spawn(this.options.ompPath, args, {
      cwd: this.options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.closed = new Promise<void>((resolve) => {
      // 'exit' alone does not mean all stdout reached us. 'close' follows stdio closure.
      this.finishClose = (code) => {
        if (!this.proc) return;
        this.ready = false;
        this.closing = true;
        this.proc = undefined;
        this.clearWrites();
        this.rejectPending(this.failure ?? new Error(`OMP RPC process closed (code ${code ?? "null"})`));
        this.finishClose = undefined;
        this.emit("exit", code, this.failure);
        resolve();
      };
      proc.once("close", this.finishClose);
    });
    proc.once("error", err => this.fail(err));
    proc.once("exit", () => { void this.dispose(); }); // Drain remaining output; stop admitting writes.
    proc.stdin.on("error", err => this.fail(err));
    proc.stdin.on("drain", () => this.flush());
    proc.stdout.on("error", err => this.fail(err));
    proc.stdout.on("data", (bytes: Buffer) => {
      if (this.failure) return; // Still drain the pipe, never publish anything after corruption.
      try {
        for (const frame of this.frames.push(bytes)) this.onFrame(frame);
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    proc.stdout.once("end", () => {
      try {
        this.frames.finish();
        if (!this.closing && this.readyInfo) {
          this.fail(new Error("OMP stdout closed unexpectedly; responses are no longer observable"));
        } else {
          // No further response can arrive. For a pre-handshake refusal retain stderr
          // through child close instead of replacing the native reason with a generic EOF.
          this.clearWrites();
          this.rejectPending(this.failure ?? new Error("OMP stdout closed"));
          if (this.closing && proc.stdin.writable) proc.stdin.end();
          void this.dispose();
        }
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      if (!this.ready) this.startupStderr = (this.startupStderr + chunk).slice(-4096);
      const text = chunk.trim();
      if (text) {
        this.emit("stderr", text);
      }
    });

    await this.waitForWireReady(20_000);
    // Extension startup can ask for UI before it accepts negotiation. onFrame delivers
    // those requests immediately, and send() permits answers while start() is pending.
    result(await this.exchange({ type: "negotiate_protocol", protocolVersion: 2 }, 120_000));
    if (!this.frames.negotiated) throw new Error("OMP protocol v2 negotiation failed");
    result(await this.exchange({ type: "set_event_filter", events: null, messageUpdates: "delta" }, 10_000));
    if (this.closing) throw this.failure ?? new Error("OMP closed during startup");
    this.ready = true;
    this.startupStderr = "";
    this.emit("ready");
  }

  private onFrame(event: OmpRpcEvent): void {
    // No host tools or URI schemes are registered. Complete native waiters
    // privately; never interpret names, URLs, arguments or write contents.
    if (event.type === "host_tool_cancel" || event.type === "host_uri_cancel") return;
    if (event.type === "host_tool_call" || event.type === "host_uri_request") {
      if (this.closing) return; // Native stdin EOF already cancels pending host requests.
      const id = event.id;
      if (typeof id !== "string" || !id) throw new Error("OMP host request has no correlation ID");
      if (event.type === "host_tool_call") {
        this.write({ type: "host_tool_result", id, isError: true,
          result: { content: [{ type: "text", text: "Host tool is not registered" }] } });
      } else {
        this.write({ type: "host_uri_result", id, isError: true, error: "Host URI scheme is not registered" });
      }
      return;
    }
    if (event.type === "ready") {
      if (this.readyInfo) throw new Error("Duplicate OMP ready frame");
      this.readyInfo = event;
      if (!Array.isArray(event.supportedProtocolVersions) || !event.supportedProtocolVersions.includes(2)) {
        throw new Error("This OMP binary does not advertise RPC protocol v2");
      }
      this.frames.configure(event);
      this.emit("wireReady");
    } else if (event.type === "rpc_frame_error") {
      this.emit("event", event);
      throw new Error(`OMP lost ${event.originalType ?? "an event"}; transcript incomplete: ${event.error ?? "frame delivery failed"}`);
    } else if (event.type === "response") {
      this.resolveResponse(event);
    } else if (event.type === "message_update") {
      const update = event.assistantMessageEvent ?? event.event;
      if (update) this.emit("messageUpdate", update as AssistantMessageEvent);
    } else if (event.type === "thinking_level_changed" && typeof event.thinkingLevel === "string") {
      this.emit("thinkingLevelChanged", event.thinkingLevel);
    } else if (event.type === "command_output" && typeof event.text === "string") {
      this.emit("commandOutput", event.text);
    }
    this.emit("event", event);
  }

  private waitForWireReady(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onExit = (code: number | null) => {
        cleanup();
        const reason = this.startupStderr.trim();
        reject(new Error(`OMP exited before ready (code ${code ?? "null"})${reason ? `: ${reason}` : ""}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out waiting for omp RPC ready"));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        this.off("wireReady", onReady);
        this.off("error", onError);
        this.off("exit", onExit);
      };

      this.on("wireReady", onReady);
      this.on("error", onError);
      this.on("exit", onExit);
    });
  }

  send(command: Record<string, unknown>): void {
    if (!this.ready && !(this.readyInfo && command.type === "extension_ui_response")) {
      throw this.failure ?? new Error("OMP RPC session is not ready");
    }
    this.write(command);
  }

  private write(command: Record<string, unknown>, requestId?: string): void {
    const stdin = this.proc?.stdin;
    if (this.closing || !stdin?.writable) throw this.failure ?? new Error("OMP RPC process is not running");
    const line = `${JSON.stringify(command)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes - 1 > this.frames.logical) throw new Error("OMP input exceeds the logical frame limit");
    if (!this.blocked) {
      this.blocked = !stdin.write(line);
      return;
    }
    if (this.queuedBytes + bytes > this.frames.logical) throw new Error("OMP input queue is full");
    const node: QueuedWrite = { line, bytes, requestId };
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
    this.queuedBytes += bytes;
  }

  private flush(): void {
    const stdin = this.proc?.stdin;
    if (!stdin?.writable || this.failure) return;
    this.blocked = false;
    while (this.head && !this.blocked) {
      const node = this.head;
      this.head = node.next;
      if (!this.head) this.tail = undefined;
      this.queuedBytes -= node.bytes;
      // If this command expired before entering the pipe, don't execute it later.
      if (!node.requestId || this.pending.has(node.requestId)) this.blocked = !stdin.write(node.line);
    }
    if (this.closing && !this.head) stdin.end();
  }

  private clearWrites(): void {
    this.head = this.tail = undefined;
    this.queuedBytes = 0;
  }

  private rejectPending(err: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(err);
    }
    this.pending.clear();
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    this.clearWrites();
    this.rejectPending(err);
    if (this.closing && this.proc?.stdin.writable) this.proc.stdin.end();
    void this.dispose();
    if (this.listenerCount("error")) this.emit("error", err);
  }

  private resolveResponse(event: OmpRpcEvent): void {
    if (typeof event.id !== "string") return;
    const pending = this.pending.get(event.id);
    if (!pending || pending.command !== event.command) return;
    clearTimeout(pending.timer);
    this.pending.delete(event.id);
    // The following frame can be in the same read. Don't wait for a promise continuation
    // before switching decoders or projection mode.
    const data = event.data as Record<string, unknown> | null | undefined;
    if (event.success === true && event.command === "negotiate_protocol" && data?.protocolVersion === 2) {
      this.frames.negotiated = true;
    } else if (event.success === true && event.command === "set_event_filter") {
      this.deltaProjection = data?.messageUpdates === "delta";
    }
    pending.resolve(event);
  }

  request(command: Record<string, unknown>, timeoutMs = 10_000): Promise<OmpRpcEvent> {
    if (!this.ready) return Promise.reject(this.failure ?? new Error("OMP RPC session is not ready"));
    return this.exchange(command, timeoutMs);
  }

  private exchange(command: Record<string, unknown>, timeoutMs: number): Promise<OmpRpcEvent> {
    const id = randomUUID();
    const commandName = String(command.type ?? "unknown");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${commandName} response`));
      }, timeoutMs);
      this.pending.set(id, { command: commandName, resolve, reject, timer });
      try {
        this.write({ ...command, id }, id);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async call<T>(command: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    return result<T>(await this.request(command, timeoutMs));
  }

  getState(): Promise<Record<string, unknown>> {
    return this.call({ type: "get_state" });
  }

  getMessagesPage(cursor?: string, limit = 64): Promise<MessagesPage> {
    return this.call({ type: "get_messages_page", cursor, limit }, 30_000);
  }

  setModel(provider: string, modelId: string): Promise<Record<string, unknown>> {
    return this.call({ type: "set_model", provider, modelId });
  }

  async getAvailableModels(): Promise<unknown[]> {
    return (await this.call<{ models: unknown[] }>({ type: "get_available_models" })).models;
  }

  setThinkingLevel(level: string): Promise<void> {
    return this.call({ type: "set_thinking_level", level });
  }

  async cycleThinkingLevel(): Promise<string | null> {
    const data = await this.call<{ level?: string } | string | null>({ type: "cycle_thinking_level" });
    return typeof data === "string" ? data : (data?.level ?? null);
  }
  exportHtml(): Promise<{ path: string }> {
    return this.call({ type: "export_html" });
  }

  getSessionStats(): Promise<Record<string, unknown>> {
    return this.call({ type: "get_session_stats" });
  }

  compact(): Promise<Record<string, unknown>> {
    return this.call({ type: "compact" });
  }

  async dispose(graceMs = 30_000): Promise<void> {
    if (this.closing) return this.closed;
    this.closing = true;
    this.ready = false;
    const proc = this.proc;
    if (!proc) return;
    // EOF is the RPC shutdown signal. Don't destroy stdout: accepted commands and
    // session disposal may still deliver replies, notices and durable session IDs.
    if (!this.head) proc.stdin.end();
    const term = setTimeout(() => proc.kill("SIGTERM"), graceMs);
    const kill = setTimeout(() => {
      proc.kill("SIGKILL");
      // A surviving descendant can hold an inherited writer open indefinitely,
      // even after the direct child exited. Release our handles and settle locally.
      proc.stdin.destroy();
      proc.stdout.destroy();
      proc.stderr.destroy();
      this.failure ??= new Error("OMP output did not close before the shutdown deadline");
      this.finishClose?.(proc.exitCode);
    }, graceMs + 1_000);
    try {
      await this.closed;
    } finally {
      clearTimeout(term);
      clearTimeout(kill);
    }
  }
}
