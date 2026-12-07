import { runOmpCli, type CliScope } from "./cliOperations";
import { isFullSessionId } from "./sessionCatalog";

/** Render the complete saved thread, not the bounded messages visible in chat. */
export async function renderSessionPlainText(executable: string, cwd: string, sessionId: string, scope?: CliScope): Promise<string> {
  if (!isFullSessionId(sessionId)) throw new Error("A full saved OMP session ID is required.");
  const { stdout } = await runOmpCli(executable, ["render", sessionId, "--plain"], cwd, undefined, scope);
  return stdout;
}

export function suggestExportFileName(title?: string, sessionId?: string): string {
  const raw = (title || "omp-session").trim() || "omp-session";
  const slug = raw
    .replace(/[^\w\s.-]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48)
    .toLowerCase();
  const id = sessionId?.trim().slice(0, 8);
  const base = slug || "omp-session";
  return id ? `${base}-${id}.txt` : `${base}.txt`;
}
