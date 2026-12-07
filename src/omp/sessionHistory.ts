import { randomUUID } from "crypto";
import { collectToolFileRefs, preview } from "./toolPaths";
import type { Attachment, ChatMessage, MessagePart, ToolCallPart } from "./types";

const HISTORY_SIZE = 80;
const PART_WINDOW = 48;
const TEXT_LIMIT = 16_384;

function textFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return preview(content, 2000);
  let out = "";
  for (const p of content) {
    if (p?.type !== "text" || typeof p.text !== "string" || !p.text) continue;
    if (out) out += "\n";
    const remaining = 2000 - out.length;
    if (remaining <= 0 || p.text.length > remaining) return out.slice(0, 1999) + p.text.slice(0, Math.max(0, remaining - 1)) + "…";
    out += p.text;
  }
  return out || undefined;
}

function displayFallback(block: Record<string, unknown>): MessagePart {
  if (block.type === "redactedThinking") return {kind:"thinking", text:"Reasoning redacted by the provider."};
  if (block.type === "image") {
    const mime = typeof block.mimeType === "string" && /^image\/[a-z0-9.+-]{1,32}$/i.test(block.mimeType) ? block.mimeType : "image";
    return {kind:"text",text:`Image (${mime}); inline source not loaded.`};
  }
  // Show unfamiliar content literally. Neither embedded fences nor <think>
  // syntax may change its interpretation, and data is bounded before encoding.
  const source = (preview(block, 640) || "Unknown content").replace(/`/g, "\\u0060").replace(/</g, "\\u003c");
  return {kind:"text",text:`\`\`\`text\n${source}\n\`\`\``};
}

export function projectTool(tool: ToolCallPart): ToolCallPart {
  const fileRefs = tool.fileRefs?.slice(0, 8).filter(ref => ref.path.length <= 2048).map(ref => ({...ref}));
  return {
    kind: "tool", id: tool.id, name: tool.name.slice(0, 128), status: tool.status,
    inputPreview: preview(tool.inputPreview, 800), outputPreview: preview(tool.outputPreview, 2000),
    fileRefs, filePaths: fileRefs?.length ? undefined : tool.filePaths?.slice(0, 8).filter(path => path.length <= 2048),
  };
}

/** Expose attachment chips, never the source text/base64 intended for OMP.
 * Keep every composer ID so no attachment is silently sent out of view. */
export function projectAttachments(attachments: readonly Attachment[], limit = attachments.length): Attachment[] {
  const chips: Attachment[] = [];
  let thumbBudget = 32_768;
  for (let i = 0; i < Math.min(limit, attachments.length); i++) {
    const {id, kind, label, path, fsPath, previewDataUrl} = attachments[i];
    const thumbnail = previewDataUrl && previewDataUrl.length <= Math.min(thumbBudget, 8192) ? previewDataUrl : undefined;
    thumbBudget -= thumbnail?.length ?? 0;
    chips.push({id, kind, label: label.slice(0, 256), previewDataUrl: thumbnail,
      path: path && path.length <= 4096 ? path : undefined, fsPath: fsPath && fsPath.length <= 4096 ? fsPath : undefined});
  }
  return chips;
}

/** A bounded DTO, never a mutable reference to a running OMP message. endIndex is exclusive. */
export function projectMessage(message: ChatMessage, endIndex = (message.partOffset ?? 0) + message.parts.length): ChatMessage {
  const sourceOffset = message.partOffset ?? 0;
  const end = Math.max(0, Math.min(message.parts.length, Math.trunc(endIndex) - sourceOffset));
  const start = Math.max(0, end - PART_WINDOW);
  const partOffset = sourceOffset + start;
  let remaining = TEXT_LIMIT;
  const parts = message.parts.slice(start, end).map(part => {
    if (part.kind === "tool") return projectTool(part);
    const text = part.text.slice(0, remaining);
    remaining -= text.length;
    return {...part, text, textTruncated: part.textTruncated || text.length < part.text.length};
  });
  const attachments = message.attachments && projectAttachments(message.attachments, 12);
  return { id: message.id, role: message.role, createdAt: message.createdAt, streaming: message.streaming,
    partOffset, partCount: message.partCount ?? message.parts.length, parts, attachments };
}

export function projectMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const window: ChatMessage[] = [];
  let historical = 0;
  let chars = 0;
  for (let i = messages.length - 1; i >= 0; --i) {
    const row = messages[i];
    if (!row.streaming && (++historical > HISTORY_SIZE || chars > 512 * 1024)) continue;
    const projected = projectMessage(row);
    for (const p of projected.parts) {
      chars += p.kind === "tool" ? (p.inputPreview?.length ?? 0) + (p.outputPreview?.length ?? 0)
        + (p.fileRefs ?? p.filePaths ?? []).reduce((n, ref) => n + (typeof ref === "string" ? ref : ref.path).length, 0) : p.text.length;
    }
    for (const a of projected.attachments ?? []) chars += (a.previewDataUrl?.length ?? 0) + (a.fsPath?.length ?? 0) + (a.path?.length ?? 0);
    window.push(projected);
  }
  return window.reverse();
}

function createdAtOf(raw: Record<string, unknown>, fallback: number): number {
  const ts = raw.timestamp ?? (raw.message as Record<string, unknown> | undefined)?.timestamp;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 1e12) {
    return ts;
  }
  if (typeof ts === "string") {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/**
 * Convert omp `get_messages` payload into UI ChatMessage list.
 * toolResult rows are folded into the matching assistant toolCall parts.
 */
export function chatMessagesFromOmp(rawMessages: unknown[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const toolIndex = new Map<string, { messageIndex: number; partIndex: number }>();
  let fallbackTime = Date.now();

  // Skip old turns before converting their payloads. Tool results following the
  // oldest retained call are still folded, including across input pages.
  let start = rawMessages.length;
  let count = 0;
  while (start > 0 && count < HISTORY_SIZE) {
    const raw = rawMessages[--start] as Record<string, unknown> | null;
    const role = raw?.type === "message" ? (raw.message as Record<string, unknown> | null)?.role : raw?.role;
    if (role === "user" || role === "assistant" || role === "bashExecution") ++count;
  }
  for (let i = start; i < rawMessages.length; ++i) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const row = entry.type === "message" ? entry.message as Record<string, unknown> : entry;
    if (!row || typeof row !== "object") continue;
    const durableId = entry.type === "message" && typeof entry.id === "string" ? entry.id : undefined;
    const role = String(row.role ?? "");
    fallbackTime += 1;
    const createdAt = createdAtOf(row, fallbackTime);

    if (role === "bashExecution") {
      const id = durableId ?? randomUUID();
      const result = row.cancelled ? "cancelled" : typeof row.exitCode === "number" ? `exit ${row.exitCode}` : "";
      const flags = [row.excludeFromContext ? "excluded from model context" : "", result, row.truncated ? "output truncated by OMP" : ""].filter(Boolean);
      const command = preview(row.command, 600) ?? "";
      out.push({id, role: "system", createdAt, parts: [{
        kind: "tool", id: `${id}:bash`, name: "bash", status: row.cancelled || (typeof row.exitCode === "number" && row.exitCode !== 0) ? "error" : "done",
        inputPreview: `${flags.length ? `[${flags.join(", ")}] ` : ""}${row.excludeFromContext ? "!!" : "!"}${command}`,
        // The owner's editor can open this exact native output. Only the
        // bounded projectTool DTO crosses into the renderer.
        outputPreview: typeof row.output === "string" ? row.output : undefined,
      }]});
      continue;
    }

    if (role === "user") {
      const nested = row.message as Record<string, unknown> | undefined;
      const content = Array.isArray(row.content)
        ? row.content
        : Array.isArray(nested?.content)
          ? (nested.content as unknown[])
          : [];
      const parts: MessagePart[] = [];
      if (typeof row.content === "string") parts.push({ kind: "text", text: row.content });
      for (const part of content) {
        if (!part || typeof part !== "object") {
          continue;
        }
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          parts.push({ kind: "text", text: p.text });
        } else parts.push(displayFallback(p));
      }
      if (parts.length === 0) {
        const text = textFromContent(content);
        if (text) {
          parts.push({ kind: "text", text });
        }
      }
      out.push({
        id: durableId ?? randomUUID(),
        role: "user",
        createdAt,
        parts,
      });
      continue;
    }

    if (role === "assistant") {
      const content = Array.isArray(row.content) ? row.content : [];
      const parts: MessagePart[] = [];
      const messageIndex = out.length;
      for (const part of content) {
        if (!part || typeof part !== "object") {
          continue;
        }
        const p = part as Record<string, unknown>;
        // Native provider replay records are not assistant display content.
        if (p.type === "fallback" || p.type === "anthropicServerTool") continue;
        if (p.type === "thinking") {
          const thinking = typeof p.thinking === "string" ? p.thinking.replace(/^\n+|\n+$/g, "") : "";
          parts.push({ kind: "thinking", text: thinking });
          continue;
        }
        if (p.type === "text" && typeof p.text === "string") {
          parts.push({ kind: "text", text: p.text });
          continue;
        }
        if (p.type === "toolCall" || p.type === "tool_call") {
          const id = String(p.id ?? p.toolCallId ?? randomUUID());
          const rawArgs = p.arguments ?? p.args ?? p.input;
          const fileRefs = collectToolFileRefs(rawArgs);
          const tool: ToolCallPart = {
            kind: "tool",
            id,
            name: String(p.name ?? p.toolName ?? "tool"),
            status: "done",
            inputPreview: preview(rawArgs, 800),
            fileRefs,
            filePaths: fileRefs.map((ref) => ref.path),
          };
          toolIndex.set(id, { messageIndex, partIndex: parts.length });
          parts.push(tool);
        } else parts.push(displayFallback(p));
      }
      const nestedMeta = (row.message as Record<string, unknown> | undefined) ?? row;
      const duration = Number(nestedMeta.duration);
      const ttft = Number(nestedMeta.ttft);
      let assistantParts = parts;
      if ((Number.isFinite(duration) && duration > 0) || (Number.isFinite(ttft) && ttft > 0)) {
        let firstThinking = true;
        assistantParts = parts.map((part) => {
          if (part.kind !== "thinking") {
            return part;
          }
          if (!firstThinking) {
            return part;
          }
          firstThinking = false;
          const durationMs = Number.isFinite(ttft) && ttft > 0 ? ttft : duration;
          if (!Number.isFinite(durationMs) || durationMs <= 0) {
            return part;
          }
          return {
            ...part,
            durationMs,
            startedAt: createdAt > durationMs ? createdAt - durationMs : createdAt,
            endedAt: createdAt,
          };
        });
      }

      out.push({
        id: durableId ?? randomUUID(),
        role: "assistant",
        createdAt,
        streaming: false,
        parts: assistantParts,
      });
      continue;
    }

    if (role === "toolResult" || role === "tool") {
      const id = String(row.toolCallId ?? row.id ?? "");
      if (!id) {
        continue;
      }
      const loc = toolIndex.get(id);
      if (!loc) {
        continue;
      }
      const message = out[loc.messageIndex];
      if (!message) {
        continue;
      }
      const part = message.parts[loc.partIndex];
      if (!part || part.kind !== "tool") {
        continue;
      }
      const failed = Boolean(row.isError ?? row.error);
      message.parts[loc.partIndex] = {
        ...part,
        status: failed ? "error" : "done",
        outputPreview: textFromContent(row.content) ?? preview(row.result ?? row.error),
      };
    }
  }

  return out;
}
