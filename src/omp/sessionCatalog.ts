import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runOmpCli, type CliScope } from "./cliOperations";

export interface OmpHistorySession {
  id: string;
  title: string;
}

/** v19.4.7 accepts prefixes and paths in some CLI commands; never pass either. */
export function isFullSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export async function listOmpSessions(executable: string, cwd: string, scope?: CliScope): Promise<OmpHistorySession[]> {
  const { stdout } = await runOmpCli(executable, ["__complete", "sessions"], cwd, undefined, scope);
  const rows: OmpHistorySession[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const id = line.slice(0, tab);
    if (!isFullSessionId(id) || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, title: line.slice(tab + 1).trim() || id });
  }
  return rows;
}

/** The share resolver accepts a filename suffix even when its journal header has a
 * different ID. Never give it a lookup key a second time: pin and validate the
 * exact file identified by render (same native resolveResumableSession).
 * Native saved-share consumes the journal/header only, not the HTML export sidecars. */
export async function withVerifiedSessionSnapshot<T>(
  executable: string, cwd: string, id: string, scope: CliScope, consume: (snapshot: string) => Promise<T>,
): Promise<T> {
  if (!isFullSessionId(id) || !(await listOmpSessions(executable,cwd,scope)).some(row=>row.id === id)) {
    throw new Error("Unverified OMP session identity");
  }
  const {stderr} = await runOmpCli(executable, ["render", id, "--quiet", "--timing"], cwd, undefined, scope);
  // v19.4.7's timing report, not transcript text. Reject ambiguous lines and relative filenames.
  const headers = [...stderr.matchAll(/^session  ([^\r\n]+\.jsonl)\r?$/gm)];
  const source = headers.length === 1 ? headers[0][1] : "";
  return withSelectedSessionSnapshot(source, (snapshot, header) => {
    if (header.id !== id || header.cwd !== cwd) throw new Error("OMP session header does not match");
    return consume(snapshot);
  });
}

/** Pin a user-selected file, never an ID-prefix resolution. Keep the snapshot
 * private through confirmation and upload; do not expose its contents in errors. */
export async function withSelectedSessionSnapshot<T>(
  source: string, consume: (snapshot: string, header: {id: string; cwd: string}) => Promise<T>,
): Promise<T> {
  if (!isAbsolute(source) || !source.endsWith(".jsonl")) throw new Error("No verified OMP source path");
  const before = await lstat(source, {bigint:true});
  if (!before.isFile() || before.size === 0n) throw new Error("OMP source is not a regular session file");
  const dir = await mkdtemp(join(tmpdir(), "omp-private-session-"));
  try {
    const snapshot = join(dir, "session.jsonl");
    await copyFile(source, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(snapshot, 0o600);
    const after = await lstat(source, {bigint:true});
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
      throw new Error("OMP session changed during snapshot");
    }
    const file = await open(snapshot, "r");
    let identity: {id:string; cwd:string};
    try {
      const {buffer,bytesRead} = await file.read(Buffer.alloc(64 * 1024),0,64 * 1024,0);
      const end = buffer.subarray(0,bytesRead).indexOf(10);
      if (end < 0) throw new Error("Missing OMP header");
      let header: unknown;
      try { header = JSON.parse(buffer.toString("utf8",0,end)); }
      catch { throw new Error("Invalid OMP session header"); }
      if (!header || typeof header !== "object" || !("type" in header) || header.type !== "session" ||
        !("id" in header) || typeof header.id !== "string" || !isFullSessionId(header.id) ||
        !("cwd" in header) || typeof header.cwd !== "string" || !isAbsolute(header.cwd)) {
        throw new Error("Invalid OMP session identity");
      }
      identity = {id:header.id, cwd:header.cwd};
    } finally { await file.close(); }
    return await consume(snapshot,identity);
  } finally { await rm(dir, {recursive:true, force:true}); }
}
