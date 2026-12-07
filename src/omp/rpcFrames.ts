import { TextDecoder } from "node:util";
import type { OmpRpcEvent } from "./types";

// v19.4.7 rpc-frame.ts wire limits (physical includes the LF; logical does not).
const PHYSICAL = 1024 * 1024;
const LOGICAL = 64 * PHYSICAL;
const SEGMENT = 256 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function limit(value: unknown, ceiling: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Invalid OMP frame limit in ready handshake");
  }
  return Math.min(ceiling, value);
}

function parse(bytes: Buffer): OmpRpcEvent {
  const frame: unknown = JSON.parse(utf8.decode(bytes));
  if (!frame || typeof frame !== "object" || !("type" in frame) || typeof frame.type !== "string") {
    throw new Error("Expected an OMP frame object with a type");
  }
  return frame as OmpRpcEvent;
}

/** One decoder per stdout stream. Apply handshake limits and negotiation between frames, not reads. */
export class RpcFrames {
  private physical = PHYSICAL;
  logical = LOGICAL;
  negotiated = false;
  private line: Buffer[] = [];
  private lineLength = 0;
  private pending?: { id: string; count: number; length: number; chunks: Buffer[]; received: number };

  configure(ready: OmpRpcEvent): void {
    this.physical = limit(ready.maxFrameBytes, PHYSICAL);
    this.logical = limit(ready.maxReassembledFrameBytes, LOGICAL);
  }

  *push(input: Buffer): Generator<OmpRpcEvent> {
    for (let start = 0; start < input.length;) {
      const lf = input.indexOf(10, start);
      const end = lf < 0 ? input.length : lf;
      const length = this.lineLength + end - start;
      if (length + 1 > this.physical) throw new Error("Physical OMP frame exceeds transport limit");
      const part = input.subarray(start, end);
      if (lf < 0) {
        this.line.push(part);
        this.lineLength = length;
        return;
      }
      let bytes = part;
      if (this.line.length) {
        this.line.push(part);
        bytes = Buffer.concat(this.line, length);
        this.line = [];
        this.lineLength = 0;
      }
      const frame = this.accept(parse(bytes));
      if (frame) yield frame;
      start = end + 1;
    }
  }

  finish(): void {
    if (this.lineLength || this.pending) throw new Error("Incomplete OMP frame at stdout EOF");
  }

  private accept(frame: OmpRpcEvent): OmpRpcEvent | undefined {
    if (frame.type !== "rpc_chunk") {
      if (this.pending) throw new Error("OMP chunk sequence interrupted");
      return frame;
    }
    if (!this.negotiated) throw new Error("OMP chunk received before protocol v2 negotiation");
    const { chunkId, count, index, byteLength, data } = frame;
    if (typeof chunkId !== "string" || !chunkId || chunkId.length > 128 ||
      typeof count !== "number" || !Number.isSafeInteger(count) || count < 2 || count > LOGICAL / SEGMENT ||
      typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= count ||
      typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < this.physical || byteLength > this.logical) {
      throw new Error("Invalid OMP chunk metadata or declared length");
    }
    if (!this.pending) {
      if (index !== 0) throw new Error("OMP chunk sequence must start at index 0");
      this.pending = { id: chunkId, count, length: byteLength, chunks: [], received: 0 };
    }
    const seq = this.pending;
    if (chunkId !== seq.id || count !== seq.count || byteLength !== seq.length || index !== seq.chunks.length) {
      throw new Error("OMP chunk sequence mismatch");
    }
    if (typeof data !== "string" || !data || data.length > 4 * Math.ceil(SEGMENT / 3)) {
      throw new Error("Invalid OMP base64 chunk data");
    }
    // Buffer's decoder tolerates non-alphabet bytes, missing padding and noncanonical tail bits.
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > SEGMENT || bytes.toString("base64") !== data) throw new Error("Invalid OMP base64 chunk data");
    seq.received += bytes.length;
    if (seq.received > byteLength) throw new Error("OMP chunk sequence exceeds declared length");
    seq.chunks.push(bytes);
    if (index + 1 < count) return;
    if (seq.received !== byteLength) throw new Error("OMP chunk sequence length mismatch");
    this.pending = undefined;
    const logical = parse(Buffer.concat(seq.chunks, byteLength));
    if (logical.type === "rpc_chunk") throw new Error("Unexpected nested OMP chunk");
    return logical;
  }
}
