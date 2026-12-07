import { chatMessagesFromOmp, projectMessage, projectTool } from "./sessionHistory";
import { logToolFileTouch } from "./toolFileLog";
import { collectToolFileRefs, preview } from "./toolPaths";
import type { ChatMessage, OmpRpcEvent, SessionChange, ToolCallPart } from "./types";

type Row = Record<string, unknown>;
const record = (v: unknown): Row => (typeof v === "object" && v !== null ? (v as Row) : {});
type Owner = { message: ChatMessage; index: number };
const rawLimit = 8 * 1024 * 1024;
// Conservative UTF-16 and object storage estimate. Never serialize/copy a full
// result to measure it. A deep or unusually complex payload goes to native history.
function weight(value: unknown): number {
  let total = 0,
    nodes = 0;
  function count(v: unknown, depth: number): void {
    if (total > rawLimit) return;
    if (++nodes > 8192 || depth > 32) {
      total = rawLimit + 1;
      return;
    }
    total += 32;
    if (typeof v === "string") {
      total += 2 * v.length;
      return;
    }
    if (v && typeof v === "object")
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        total += 2 * k.length + 16;
        count((v as Row)[k], depth + 1);
        if (total > rawLimit) break;
      }
  }
  count(value, 0);
  return total;
}
// A sliced V8 string can pin its entire multi-megabyte backing string.
const short = (v: unknown, limit: number) => {
  const s = preview(v, limit);
  return s && (typeof v !== "string" || v.length > limit)
    ? Buffer.from(s, "utf16le").toString("utf16le")
    : s;
};

/** A pipe's messageId identifies one live message, never a journal entry. Tool execution
 * has its own correlation ID and can finish after its message or inside a different reply. */
export class LiveTranscript {
  private messages: ChatMessage[] = [];
  private readonly streams = new Map<
    string,
    { message: ChatMessage; slots: Map<number, number> }
  >();
  private readonly tools = new Map<string, Owner>();
  private readonly earlyTools = new Map<string, OmpRpcEvent>();
  private bodies = new Map<string, { value: unknown; bytes: number }>();
  private used = 0;
  private drop(id: string): void {
    const item = this.bodies.get(id);
    if (item) {
      this.used -= item.bytes;
      this.bodies.delete(id);
    }
  }
  private retain(id: string, value: unknown): void {
    this.drop(id);
    const bytes = weight(value);
    if (bytes > rawLimit) return;
    while (this.used + bytes > rawLimit) this.drop(this.bodies.keys().next().value!);
    this.bodies.set(id, { value, bytes });
    this.used += bytes;
  }
  ownsTool(id: string, toolId: string): boolean {
    return this.tools.get(toolId)?.message.id === id;
  }
  earlier = false;
  constructor(private readonly emit: (change: SessionChange) => void) {}

  window(): ChatMessage[] {
    return this.messages;
  }
  hasOpenReply(): boolean {
    for (const { message } of this.streams.values()) if (message.role === "assistant") return true;
    return false;
  }
  getToolResult(id: string, toolId: string): unknown {
    return this.ownsTool(id, toolId) ? this.bodies.get(toolId)?.value : undefined;
  }
  replace(messages: ChatMessage[]): void {
    this.messages = messages.slice(-80);
    this.streams.clear();
    this.tools.clear();
    this.earlyTools.clear();
    this.bodies.clear();
    this.used = 0;
    this.earlier = messages.length > 80;
    for (const message of this.messages) this.indexTools(message);
  }
  appendHistoryPage(rawMessages: unknown[]): void {
    let shellOffset = 0;
    for (const message of chatMessagesFromOmp(rawMessages)) {
      this.messages.push(message);
      this.indexTools(message);
      const part = message.parts[0];
      if (part?.kind === "tool" && part.id === `${message.id}:bash`) {
        for (; shellOffset < rawMessages.length; ) {
          const entry = record(rawMessages[shellOffset++]),
            row = entry.type === "message" ? record(entry.message) : entry;
          if (row.role === "bashExecution") {
            this.retain(part.id, row);
            break;
          }
        }
      }
    }
    this.trim();
    // A result may be on the page *after* its call. Retain the full result
    // only while its owning article is in the window; the webview gets a preview.
    for (const raw of rawMessages) {
      const entry = record(raw);
      const row = entry.type === "message" ? record(entry.message) : entry;
      if (row.role !== "toolResult" && row.role !== "tool") continue;
      const owner = this.tools.get(String(row.toolCallId ?? row.id));
      if (!owner) continue;
      const part = owner.message.parts[owner.index] as ToolCallPart;
      this.retain(part.id, row);
      part.status = row.isError || row.error ? "error" : "done";
      part.outputPreview = short(row.content ?? row.result ?? row.error, 2000);
    }
  }
  private indexTools(message: ChatMessage): void {
    message.parts.forEach((part, index) => {
      if (part.kind === "tool") {
        this.tools.set(part.id, { message, index });
        if (part.id === `${message.id}:bash` && part.outputPreview !== undefined) {
          part.outputPreview = short(part.outputPreview, 2000);
        }
      }
    });
  }
  private trim(): void {
    while (this.messages.length - this.streams.size > 80) {
      const i = this.messages.findIndex((m) => !this.streams.has(m.id));
      if (i < 0) return;
      const [old] = this.messages.splice(i, 1);
      for (const part of old.parts)
        if (part.kind === "tool" && this.tools.get(part.id)?.message === old) {
          this.tools.delete(part.id);
          this.drop(part.id);
        }
      this.earlier = true;
    }
  }
  shell(command: string, result: Row, excludeFromContext: boolean): void {
    const [message] = chatMessagesFromOmp([
      {
        ...result,
        role: "bashExecution",
        command,
        excludeFromContext,
        timestamp: Date.now(),
      },
    ]);
    this.indexTools(message);
    const part = message.parts[0];
    if (part.kind === "tool") this.retain(part.id, result);
    this.messages.push(message);
    this.trim();
    this.emit({ type: "messageEnd", message: projectMessage(message) });
  }
  private stream(id: string, raw: Row) {
    let state = this.streams.get(id);
    if (!state) {
      const role = raw.role;
      if (role !== "assistant" && role !== "user") return;
      const message: ChatMessage = {
        id,
        createdAt: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
        role,
        parts: [],
        streaming: true,
      };
      this.messages.push(message);
      state = { message, slots: new Map() };
      this.streams.set(id, state);
      this.trim();
      this.emit({ type: "messageStart", message: projectMessage(message) });
    }
    return state;
  }
  private tool(event: OmpRpcEvent): void {
    const id = event.toolCallId;
    if (typeof id !== "string") return;
    const owner = this.tools.get(id);
    if (!owner) {
      // Nested streams make "last assistant" ambiguous. Wait for the actual
      // call block instead of attaching an early execution event to another reply.
      if (this.streams.size) {
        if (!this.earlyTools.has(id) && this.earlyTools.size >= 80) {
          const evicted = this.earlyTools.keys().next().value!;
          this.earlyTools.delete(evicted);
          this.drop(evicted);
        }
        const raw = event.result ?? event.partialResult;
        if (raw !== undefined) this.retain(id, raw);
        this.earlyTools.set(id, {
          type: event.type,
          toolName: event.toolName,
          toolCallId: id,
          isError: event.isError,
          args: short(event.args, 800),
          outputPreview: short(raw, 2000),
        });
      }
      return;
    }
    const part = owner.message.parts[owner.index] as ToolCallPart;
    if (typeof event.toolName === "string") part.name = event.toolName;
    if (event.args !== undefined) {
      part.inputPreview = preview(event.args, 800);
      part.fileRefs = collectToolFileRefs(event.args);
      part.filePaths = part.fileRefs.map((ref) => ref.path);
    }
    part.status =
      event.type === "tool_execution_end" ? (event.isError ? "error" : "done") : "running";
    const result = event.result ?? event.partialResult;
    if (result !== undefined) {
      this.retain(id, result);
      part.outputPreview = short(result, 2000);
    } else if (typeof event.outputPreview === "string") part.outputPreview = event.outputPreview;
    this.emit({
      type: "toolUpdate",
      id: owner.message.id,
      index: owner.index,
      tool: projectTool(part),
    });
    if (event.type !== "tool_execution_update")
      logToolFileTouch({ id, name: part.name, status: part.status, paths: part.filePaths ?? [] });
  }
  accept(event: OmpRpcEvent): void {
    if (event.type.startsWith("tool_execution_")) {
      this.tool(event);
      return;
    }
    if (
      event.type !== "message_start" &&
      event.type !== "message_end" &&
      event.type !== "message_update"
    )
      return;
    const raw = record(event.message),
      id = event.messageId;
    if (typeof id !== "string") return;
    if (raw.role === "toolResult") {
      if (event.type === "message_end")
        this.tool({
          type: "tool_execution_end",
          toolCallId: raw.toolCallId,
          toolName: raw.toolName,
          isError: raw.isError,
          result: raw,
        });
      return;
    }
    const state = this.stream(id, raw);
    if (!state) return;
    const { message, slots } = state;
    if (event.type === "message_end") {
      const [final] = chatMessagesFromOmp([raw]);
      if (final) {
        // Keep confirmed execution outcomes when reconciling the final authoritative call blocks.
        for (const [index, p] of final.parts.entries())
          if (p.kind === "tool") {
            const owner = this.tools.get(p.id),
              old = owner?.message.parts[owner.index];
            if (old?.kind === "tool") {
              p.status = old.status;
              p.outputPreview = old.outputPreview;
            } else {
              p.status = "running";
            }
          } else if (p.kind === "thinking" && p.durationMs === undefined) {
            const prior = message.parts[index];
            if (prior?.kind === "thinking" && prior.startedAt !== undefined) {
              p.startedAt = prior.startedAt;
              p.endedAt = prior.endedAt ?? Date.now();
              p.durationMs = Math.max(0, p.endedAt - p.startedAt);
            }
          }
        const authoritative = new Set(
          final.parts.flatMap((p) => (p.kind === "tool" ? [p.id] : [])),
        );
        for (const old of message.parts)
          if (old.kind === "tool" && !authoritative.has(old.id)) {
            this.tools.delete(old.id);
            this.drop(old.id);
          }
        message.parts = final.parts;
      }
      message.streaming = false;
      this.indexTools(message);
      this.streams.delete(id);
      this.trim();
      this.emit({ type: "messageEnd", message: projectMessage(message) });
      for (const part of message.parts) {
        if (part.kind !== "tool") continue;
        const early = this.earlyTools.get(part.id);
        if (early) {
          this.earlyTools.delete(part.id);
          this.tool(early);
        }
      }
      return;
    }
    if (event.type === "message_start") return;
    const ev = record(event.assistantMessageEvent),
      idx = ev.contentIndex;
    if (typeof idx !== "number") return;
    const type = ev.type;
    if (type === "toolcall_start" || type === "toolcall_end") {
      const tool = record(
        ev.toolCall ?? ev.block ?? (record(ev.partial).content as unknown[] | undefined)?.[idx],
      );
      if (typeof tool.id === "string" && !this.tools.has(tool.id)) {
        const index = message.parts.length;
        slots.set(idx, index);
        this.tools.set(tool.id, { message, index });
        message.parts.push({
          kind: "tool",
          id: tool.id,
          name: String(tool.name ?? "tool"),
          status: "running",
        });
        this.tool({
          type: "tool_execution_start",
          toolCallId: tool.id,
          toolName: tool.name,
          args: tool.arguments,
        });
        const early = this.earlyTools.get(tool.id);
        if (early) {
          this.earlyTools.delete(tool.id);
          this.tool(early);
        }
      }
      return;
    }
    const kind =
      type === "thinking_start" || type === "thinking_delta" || type === "thinking_end"
        ? "thinking"
        : type === "text_start" || type === "text_delta" || type === "text_end"
          ? "text"
          : undefined;
    if (!kind) return;
    let index = slots.get(idx);
    if (index === undefined) {
      index = message.parts.length;
      slots.set(idx, index);
      message.parts.push(
        kind === "text"
          ? { kind, text: "" }
          : { kind, text: "", streaming: true, startedAt: Date.now() },
      );
    }
    const part = message.parts[index];
    if (part.kind !== kind) return;
    if (type === "thinking_end" || type === "text_end") {
      if (typeof ev.content === "string") part.text = ev.content;
      if (part.kind === "thinking") {
        part.streaming = false;
        part.endedAt = Date.now();
        part.durationMs = part.endedAt - (part.startedAt ?? part.endedAt);
      }
      return;
    }
    const delta = typeof ev.delta === "string" ? ev.delta : "";
    // Keep the source for the editor, but an arbitrarily large single delta never
    // makes an arbitrarily large bridge post (or expands a sidebar article forever).
    const remaining = 16_384 - part.text.length;
    part.text += delta;
    if (remaining > 0)
      this.emit({ type: "partDelta", id, index, kind, delta: delta.slice(0, remaining) });
  }
}
