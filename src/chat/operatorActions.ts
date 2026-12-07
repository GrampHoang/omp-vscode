import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as vscode from "vscode";
import { captureCliScope, decodeSessionLease, editableSettings, fieldChoices, operatorRoutes, runOmpCli, scopedArgv, validOperand, type CliScope, type OperatorRoute } from "../omp/cliOperations";
import { withSelectedSessionSnapshot } from "../omp/sessionCatalog";

const prompts: Record<string, string> = {
  account: "Provider/credential ID from usage reset (for example, codex/3); not an API key",
  branch: "New Git branch name", days: "Positive number of days", destination: "Destination machine or label",
  features: "Comma-separated feature names", hostname: "Hostname or IP address (no SSH options)",
  instance: "Instance ID or PID from collab list", key: "Setting key (not its value)", leaseId: "Full session ID to probe",
  marketPlugin: "Marketplace plugin ID: name@marketplace", message: "Text (never enter credentials)", model: "Model key or selector",
  name: "Name or package reference (never enter credentials)", newName: "New name", number: "Numeric grievance ID",
  pid: "PID of the OMP instance", provider: "Provider ID", query: "Search query", revision: "Git revision",
  spec: "Scoped package, including @version when required", tag: "Registry dist-tag", tokenId: "Token ID from the registry listing (not the token value)",
  rangeSpec: "Scoped package and optional version range, e.g. @alice/pdf-tools@<1.0.0",
  unit: "Unit ID, key or label from ps list", user: "Registry username", value: "New setting value, as accepted by OMP",
};
const filePrompts: Record<string, string> = {file:"Choose input file", sessionFile:"Choose a saved session JSONL", rule:"Choose a rule Markdown file", dir:"Choose directory", save:"Choose output file", newPath:"Choose the new destination path"};
interface OperatorItem extends vscode.QuickPickItem { route?: OperatorRoute }
let channel: vscode.OutputChannel | undefined;

function withCancellation<T>(title: string, action: (signal: AbortSignal) => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({location:vscode.ProgressLocation.Notification, title, cancellable:true}, async (_, token) => {
    const controller = new AbortController(), cancel = token.onCancellationRequested(() => controller.abort());
    if (token.isCancellationRequested) controller.abort();
    try { return await action(controller.signal); } finally { cancel.dispose(); }
  });
}

async function collect(route: OperatorRoute, executable: string, cwd: string, scope: CliScope): Promise<string[] | undefined> {
  if (!route.template) return;
  const argv: string[] = [];
  for (const part of route.template) {
    if (!part.startsWith("$")) { argv.push(part); continue; }
    const key = part.slice(1), title = `${route.label} — ${prompts[key] || key}`;
    let value: string | undefined;
    // Reserve a *name*, not any file or directory, until the user confirms the exact target.
    if (key === "temporary") { argv.push(join(tmpdir(), `omp-agent-catalog-${randomUUID()}`)); continue; }
    const choices = key === "setting" ? [...(await withCancellation("OMP: discover editable settings", signal => editableSettings(executable, cwd, scope, signal))).keys()].sort() : fieldChoices[key];
    if (choices) {
      value = await vscode.window.showQuickPick(choices, { title, ignoreFocusOut: true });
    } else if (filePrompts[key]) {
      const options = {title: `${route.label} — ${filePrompts[key]}`, defaultUri: vscode.Uri.file(cwd)};
      const uri = key === "save" || key === "newPath" ? await vscode.window.showSaveDialog(options) :
        (await vscode.window.showOpenDialog({...options, canSelectFiles:key !== "dir", canSelectFolders:key === "dir", canSelectMany:false,
          ...(key === "sessionFile" ? {filters:{"OMP session":["jsonl"]}} : {})}))?.[0];
      if (uri && uri.scheme !== "file" && uri.scheme !== "vscode-remote") throw new Error("Select a path on the OMP extension host, not a virtual document.");
      value = uri?.fsPath;
    } else {
      value = await vscode.window.showInputBox({ title, ignoreFocusOut:true, validateInput: text => validOperand(key, text) ? undefined : "A valid literal value is required; options and control characters are not accepted." });
    }
    if (value === undefined) return;
    if (!validOperand(key, value)) throw new Error(`Invalid ${key}. No operation was submitted.`);
    argv.push(value);
  }
  return argv;
}

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
async function present(route: OperatorRoute, result: {stdout:string; stderr:string}, cwd: string) {
  if (route.output === "share" || route.output === "link") {
    const raw = route.output === "share" ? /^Share URL: (\S+)\s*$/m.exec(result.stdout)?.[1] : result.stdout.trim();
    let valid = false;
    if (raw && !/\s/.test(raw)) try { const url = new URL(raw); valid = ["https:", "http:"].includes(url.protocol) && !url.username && !url.password; } catch { /* Never include a malformed private URL in errors. */ }
    if (!raw || !valid) throw new Error("OMP returned no usable capability link. Do not assume publication failed; no retry was made.");
    const notice = route.output === "share" && result.stdout.includes("Note: large content was trimmed") ? " Large content was trimmed." : "";
    if (await vscode.window.showInformationMessage(`OMP returned a private link.${notice} Copy only if you intend to reveal it.`, "Copy link") === "Copy link") await vscode.env.clipboard.writeText(raw);
    return;
  }
  let report = result.stdout;
  if (route.template?.join(" ") === "plugin marketplace list") {
    // The second column is an arbitrary stored source, including signed URLs.
    const text = stripVTControlCharacters(report);
    const names = [...text.matchAll(/^  ([\w.-]+)  \S.*$/gm)].map(match => match[1]);
    if (!names.length && !text.includes("No marketplaces configured")) throw new Error("OMP returned an unrecognized marketplace list; source addresses were not displayed.");
    report = names.length ? names.join("\n") : "No marketplaces configured.";
  } else if (route.template?.[0] === "ps" && route.template[1] === "list") {
    let board: unknown;
    try { board = JSON.parse(report); } catch { /* Fail closed on schema changes. */ }
    if (!object(board) || !Array.isArray(board.reports)) throw new Error("Invalid OMP process list.");
    report = board.reports.flatMap((group: unknown) => {
      if (!object(group) || !object(group.scope) || !Array.isArray(group.units)) throw new Error("Invalid OMP process group.");
      const { kind, dir, id } = group.scope;
      const scope = kind === "global" ? "global" : kind === "project" && typeof dir === "string" ? dir : kind === "session" && typeof id === "string" ? id : undefined;
      if (!scope) throw new Error("Invalid OMP process scope.");
      return group.units.map((unit: unknown) => {
        if (!object(unit) || [unit.id, unit.label, unit.state].some(value => typeof value !== "string")) throw new Error("Invalid OMP process unit.");
        return `${unit.id}\t${unit.label}\t${scope}\t${unit.state}`;
      });
    }).join("\n") || "No process units.";
  }
  if (route.output) {
    let data: unknown;
    try { data = JSON.parse(report); } catch { /* Never interpret malformed lease data as an unheld lease. */ }
    if (!object(data)) throw new Error(`OMP returned an invalid ${route.output} report.`);
    if (route.output === "resetSetting") {
      if (typeof data.key !== "string") throw new Error("OMP returned an invalid setting-reset report.");
      report = `Reset ${data.key}.`; // Effective record/string values may contain private configuration.
    } else if (route.output === "bundledAgents") {
      if (!Array.isArray(data.written) || !data.written.every(file => typeof file === "string")) throw new Error("OMP returned an invalid bundled-agent catalog.");
      report = "Bundled definitions (not the effective project roster):\n" + data.written.map(file => basename(file, ".md")).join("\n");
    } else if (route.output === "lease") {
      report = JSON.stringify(decodeSessionLease(data), null, 2);
    } else {
      report = Object.entries(data).map(([key, entry]) => {
        if (!object(entry) || typeof entry.type !== "string" || typeof entry.description !== "string") throw new Error("OMP returned invalid setting metadata.");
        const scalar = typeof entry.value === "number" || typeof entry.value === "boolean" ||
          (entry.type === "enum" && typeof entry.value === "string" && /^[\w.-]{1,128}$/.test(entry.value));
        return `${key} (${entry.type})${scalar && !entry.redacted ? ` = ${entry.value}` : ""}: ${entry.description}`;
      }).join("\n");
    }
  }
  // The report is native plain text, never interpreted as HTML, markdown or a webview command.
  // Sensitive command failures/outputs take the private path above, never the shared result channel.
  const plain = stripVTControlCharacters(report).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "");
  channel ??= vscode.window.createOutputChannel("OMP: Operator Results");
  channel.clear(); channel.appendLine(`${route.label} — ${cwd}`);
  channel.appendLine(plain.trimEnd() || "OMP completed without stdout.");
  if (result.stderr.trim()) {
    const diagnostics = stripVTControlCharacters(result.stderr);
    const missing = route.label === "session pack" && /\bwarning: (\d+) referenced blob\(s\) are missing\b/.exec(diagnostics);
    const unpack = route.label === "session unpack" && /^(Unpacked session|Replaced the local copy of this session|The local copy of this session diverged; unpacked as a fork) \(/m.exec(diagnostics);
    if (missing) channel.appendLine(`Warning: ${missing[1]} referenced blob(s) were not packed. Those images will not load after unpacking.`);
    else if (unpack) channel.appendLine(`${unpack[1]}.`);
    else if (route.template?.[0] === "models" && /^Warning: models\.yml validation failed — the entries named below were skipped$/m.test(diagnostics)) channel.appendLine("Warning: invalid entries in models.yml were skipped. The other entries remain available.");
    else if (route.template?.[0] === "models" && /^Warning: models\.yml validation failed — custom providers disabled$/m.test(diagnostics)) channel.appendLine("Warning: models.yml failed validation. Custom providers are disabled.");
    else channel.appendLine("OMP also wrote diagnostics to stderr (not copied into this report).");
  }
  channel.show(true);
}

/** Native entrypoint only. No executable, argv, operation name or confirmation comes from a webview. */
export async function showOperatorActions(executable: string, cwd: string, initial?: "settings" | "skills" | "agents", capturedScope?: CliScope): Promise<void> {
  try {
    if (!vscode.workspace.isTrusted) throw new Error("OMP operator actions require a trusted workspace.");
    const scope = capturedScope ?? captureCliScope(cwd);
    const items: OperatorItem[] = [];
    let group: string | undefined;
    for (const route of operatorRoutes) {
      if (initial && !route.label.startsWith(({settings:"config ", skills:"skill ", agents:"agents "})[initial])) continue;
      if (route.group !== group) { group = route.group; items.push({ label: group, kind: vscode.QuickPickItemKind.Separator }); }
      items.push({ label: route.label, description: route.description, detail: route.template ? route.effect : "External workflow — no process is started", route });
    }
    const picked = await vscode.window.showQuickPick(items, {title: initial ? `OMP: ${initial}` : "OMP: Operator Actions", placeHolder:"Search commands, aliases, and effects", matchOnDescription:true, matchOnDetail:true});
    if (!picked || !items.includes(picked) || !picked.route) return;
    const route = picked.route;
    if (!route.template) { await vscode.window.showInformationMessage(route.description); return; }
    const argv = await collect(route, executable, cwd, scope);
    if (!argv) return;
    const confirm = async (verified?: {id:string;cwd:string}) => {
      if (!route.effect) return true;
      const profile = scope.profile || "default";
      const shown = [executable, ...scopedArgv(argv, scope)].map(word => JSON.stringify(word)).join(" ");
      const detail = `${route.effect}\n\nWorkspace: ${cwd}\nProfile: ${profile}${scope.agentOverride && profile === "default" ? `\nAgent root override: ${scope.agentOverride}` : ""}${verified ? `\nVerified session: ${verified.id}\nSaved session workspace: ${verified.cwd}` : ""}\nArguments (literal): ${shown}`;
      return await vscode.window.showWarningMessage(`Run ${route.label}?`, {modal:true, detail}, "Run") === "Run";
    };
    if (route.output === "share") {
      await withSelectedSessionSnapshot(argv[1], async (snapshot, header) => {
        if (!await confirm(header)) return;
        const result = await withCancellation(`OMP: ${route.label}`, signal => runOmpCli(executable, ["share", snapshot, ...argv.slice(2)], cwd, signal, scope));
        await present(route, result, cwd);
      });
      return;
    }
    if (!await confirm()) return;
    const result = await withCancellation(`OMP: ${route.label}`, async signal => {
      if (route.output !== "bundledAgents") return runOmpCli(executable, argv, cwd, signal, scope);
      if (signal.aborted || !vscode.workspace.isTrusted) throw new Error("Agent catalog export cancelled.");
      const temporary = argv[route.template!.indexOf("$temporary")];
      await mkdir(temporary, {mode:0o700}); // Exclusive: never remove a pre-existing directory.
      try { return await runOmpCli(executable, argv, cwd, signal, scope); }
      finally { await rm(temporary, {recursive:true, force:true}); }
    });
    await present(route, result, cwd);
  } catch (err) {
    await vscode.window.showErrorMessage(err instanceof Error ? err.message : "OMP operator action failed.");
  }
}
