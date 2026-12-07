import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

// The command grammar is built exclusively in the extension host. A $slot contributes
// exactly one argv element. Never dispatch free-form text to OMP: its default is launch.
export interface OperatorRoute {
  group: string;
  label: string;
  description: string;
  template?: readonly string[];
  effect?: string;
  output?: "lease" | "link" | "share" | "settings" | "resetSetting" | "bundledAgents";
}
const aliases: Record<string, string> = { plugin: "plugins", skill: "skills", images: "img", worktree: "wt", search: "q, web-search" };
const routes: OperatorRoute[] = [];
let group: string;
function add(label: string, grammar: string, description: string, effect?: string, output?: OperatorRoute["output"]) {
  const template = grammar.split(" ");
  routes.push({ group, label, template, description: aliases[template[0]] ? `${description} (alias: ${aliases[template[0]]})` : description, effect, output });
}
function external(label: string, description: string) { routes.push({ group, label, description }); }

// Metadata audited against v19.4.7 and v19.4.8 cli-commands.ts, commands/* and cli/* handlers.
group = "Sessions and CLI discovery";
external("launch", "Start/resume a session in the OMP chat view. For an interactive TUI, run omp launch in your terminal.");
external("launch · profile shortcut", "omp --profile NAME --alias COMMAND writes shell integration; create shell shortcuts in your terminal.");
add("OMP help", "--help", "List top-level commands and common launch flags");
add("OMP license", "--license", "Read installed OMP license information");
add("Command help", "$helpCommand --help", "Read a command’s flags and examples without running the operation");
add("Session candidates", "__complete sessions", "List saved IDs and labels for this workspace");
add("Model candidates", "__complete models -- $query", "Filter bundled model completion candidates");
add("completions", "completions $shell", "Print a completion script; never install or evaluate it");
add("session pack", "session pack $sessionFile $save", "Transfer an archived session", "Write the selected session and its referenced private artifacts to this archive.");
add("session unpack", "session unpack $file --cwd $dir", "Import a transferred archive", "Import the archive into the destination’s session store. OMP can replace a local copy or create a fork.");
add("session moved", "session moved $sessionFile --to $destination", "Mark a transferred session stale", "Mark this local session moved to the given label; resuming it will fork.");
add("session lease", "session lease --json -- $leaseId", "Probe ownership of an ID without taking its lease", undefined, "lease");
add("mv", "mv $dir $newPath", "Move workspace and OMP history", "Move the directory, sessions, prompt history and recaps to the new path.");
add("anonymize", "anonymize $sessionFile --out $dir", "Redact turns in a copy", "Write an anonymized copy including subagents; metadata may still be identifying.");
add("render", "render $sessionFile --plain", "Read the full saved transcript as bounded plain text");
add("read", "read $file", "Show OMP’s native read result for a selected file");
add("share", "share $sessionFile", "Publish an encrypted session snapshot", "Upload this saved session using its configured share store. Anyone with the complete link can read it.", "share");
add("share · gist", "share $sessionFile --gist", "Publish using a secret GitHub gist", "Upload the selected session to a secret gist. Anyone with the complete link can read it.", "share");
add("models ls", "models ls --kind all --json", "List every catalog kind (also models list)");
add("models ls · provider", "models ls $provider --json", "Filter the listing; never treat a provider value as an action");
add("models find", "models find $query --json", "Search model IDs and providers");
add("models refresh", "models refresh --json", "Refresh model catalog", "Contact model providers, refresh configured credentials and update the cached catalog.");
external("predict", "omp predict is a live, terminal-driven ghost-text comparison; it cannot return a static one-shot report.");

group = "Configuration, extensions and tools";
for (const [label, flags] of [["effective", ""], ["project", " --scope project"], ["global", " --scope global"]])
  add(`config list · ${label}`, `config list --json${flags}`, "List setting names, types and descriptions; sensitive values are not displayed", undefined, "settings");
add("config get", "config get $setting --json", "Inspect a non-secret setting");
add("config set", "config set $setting $value --json", "Write a non-secret setting", "Write this value to the profile’s global config. Project and environment overrides can still take precedence.");
add("config reset", "config reset $key --json", "Remove a saved key", "Remove the key from the profile’s global config (not the project layer).", "resetSetting");
external("config · sensitive and executable settings", "Use omp config get/set in a private terminal for unmasked values or settings that can run programs. Do not enter credentials here.");
add("config path", "config path", "Locate the selected OMP profile");
add("config init-xdg", "config init-xdg", "Initialize XDG directories", "Create OMP’s user XDG data, state and cache directories.");
for (const scope of ["user", "project"]) add(`agents unpack · ${scope}`, `agents unpack --${scope} --json`, `Export bundled agents to ${scope} config`, `Write bundled agent definitions into the ${scope} agents directory; existing files are skipped.`);
add("agents · bundled catalog", "agents unpack --dir $temporary --json", "List bundled definitions without installing them", "OMP has no agents list. Export bundled definitions into a fresh private temporary directory, list their names and delete that directory. No project or profile files are installed.", "bundledAgents");
external("agents · effective hub", "Use /agents in the OMP TUI to inspect effective definitions, overrides and model assignments. The CLI only exports bundled definitions; that is not the active agent roster.");
add("agents unpack · directory", "agents unpack --dir $dir --json", "Export agent files to a selected directory", "Write bundled agent definitions to this directory.");
add("agents unpack · overwrite", "agents unpack --dir $dir --force --json", "Replace bundled agent definitions in a directory", "Overwrite existing agent definitions in this directory.");
add("plugin list", "plugin list --json", "List installed plugins");
add("plugin discover", "plugin discover", "Browse available marketplace plugins");
add("plugin discover · marketplace", "plugin discover $name", "Browse one marketplace");
add("plugin doctor", "plugin doctor --json", "Inspect plugin installation health");
add("plugin doctor · fix", "plugin doctor --fix --json", "Repair installation issues", "Apply OMP’s plugin doctor repairs to the installed plugins.");
for (const action of ["install", "uninstall", "enable", "disable", "upgrade"]) {
  add(`plugin ${action}`, `plugin ${action} $name`, `${action} a named plugin`, `${action} this plugin using OMP’s native scope resolution. A marketplace upgrade without --scope reinstalls every installed scope. Installed packages can run code.`);
  add(`plugin ${action} · project marketplace`, `plugin ${action} $marketPlugin --scope project`, `${action} a project marketplace plugin`, `${action} the named marketplace plugin in the project registry; it can run code.`);
  add(`plugin ${action} · user marketplace`, `plugin ${action} $marketPlugin --scope user`, `${action} a user marketplace plugin`, `${action} the named marketplace plugin in the user registry; it can run code.`);
}
for (const action of ["install", "uninstall", "upgrade"]) add(`plugin ${action} · preview`, `plugin ${action} $marketPlugin --dry-run --scope $scope`, "Preview actions for one marketplace plugin and scope");
add("plugin upgrade · preview all", "plugin upgrade --dry-run", "Preview outdated marketplace plugins in all scopes");
add("plugin upgrade · all marketplaces", "plugin upgrade", "Upgrade outdated plugins in every marketplace scope", "Upgrade all outdated marketplace plugins across installed scopes; packages can run code.");
add("plugin marketplace update · all", "plugin marketplace update", "Refresh every configured marketplace catalog", "Refresh all registered catalogs without reinstalling their plugins.");
add("plugin link · preview", "plugin link $dir --dry-run", "Preview linking the selected local directory");
add("plugin link", "plugin link $dir", "Link a local extension", "Link the selected plugin directory into the user profile; its code may run in OMP.");
add("install", "install $name", "Install a package or link a path", "Install or link this target using OMP’s native install classifier; this can execute package code.");
add("install · dry run", "install $name --dry-run", "Preview native installation or link without applying");
add("plugin marketplace list", "plugin marketplace list", "List configured marketplace names (source addresses remain private)");
for (const action of ["add", "remove", "update"]) add(`plugin marketplace ${action}`, `plugin marketplace ${action} $name`, `${action} marketplace${action === "remove" ? " (also rm)" : ""}`, `${action} this marketplace registration or its cache.`);
add("plugin features", "plugin features $name --json", "Inspect plugin feature flags");
for (const flag of ["enable", "disable", "set"]) add(`plugin features · ${flag}`, `plugin features $name --${flag} $features`, "Change enabled feature names", `${flag} the named plugin’s feature selection.`);
add("plugin config validate", "plugin config validate --json", "Validate plugin settings against their schemas");
add("plugin config list", "plugin config list $name", "List declared settings with native secret masking (not the unredacted JSON mode)");
external("plugin config get/set", "Raw plugin-defined keys can be unschematized or credential-bearing. Use omp plugin config in a private terminal to read/write those values.");
add("plugin config delete", "plugin config delete $name $key", "Unset a plugin configuration key", "Delete this setting for the specified plugin.");
for (const action of ["install", "uninstall", "update"]) for (const global of [false, true]) {
  const scope = global ? "user" : "project";
  add(`skill ${action} · ${scope}`, `skill ${action} $name${global ? " --global" : ""}${action === "uninstall" ? "" : " --yes"}`, `${action} a named skill`, `${action} the named skill in the ${scope} skills manifest. Installs and updates admit bundled scripts.`);
}
add("skill list", "skill list --json", "List resolved workspace skills, paths and warnings");
add("skill list · directory", "skill list $dir --json", "List resolved skills for a selected directory");
add("skill install · manifest", "skill install --yes", "Install from the workspace’s skills manifest", "Install the skills listed in this workspace’s manifest, including any bundled scripts.");
add("skill update · all project", "skill update --yes", "Update installed project skills", "Update every skill in the project manifest within its pinned ranges, including bundled scripts.");
add("skill search", "skill search $query --json", "Search the configured skills registry");
add("skill info", "skill info $name --json", "Inspect one skill package");
add("skill publish · dry run", "skill publish $dir --dry-run", "Pack and validate locally, without publishing");
add("skill publish", "skill publish $dir", "Publish a skill to the configured registry", "Publish the contents of this skill directory under your registry account. Secret scanning stays enabled.");
add("skill import", "skill import $file", "Publish a .skill archive", "Publish this archive to the configured registry under your account.");
add("skill version", "skill version $bump $dir", "Bump the skill version", "Rewrite metadata.version in this directory’s SKILL.md.");
add("skill publish · scope and tag", "skill publish $dir --scope $user --tag $tag", "Publish to a specified account scope and dist-tag", "Publish this directory’s contents under the specified registry scope and tag. Secret scanning stays enabled.");
add("skill tag", "skill tag $spec $tag", "Set a registry dist-tag", "Point the dist-tag at this published skill version.");
add("skill tag rm", "skill tag rm $spec $tag", "Remove a dist-tag (also remove)", "Remove this tag from the published package.");
for (const undo of [false, true]) {
  add(`skill yank${undo ? " · undo" : ""}`, `skill yank $spec${undo ? " --undo" : ""}`, "Change published version visibility", undo ? "Restore this version to registry resolution." : "Hide this version from registry resolution.");
  add(`skill deprecate${undo ? " · undo" : ""}`, `skill deprecate $rangeSpec ${undo ? "--undo" : "$message"}`, "Change a registry deprecation", undo ? "Remove this deprecation notice." : "Publish this deprecation notice for the selected package.");
}
for (const action of ["add", "rm"]) add(`skill owner ${action}`, `skill owner ${action} $spec $user`, `Change registry ownership${action === "rm" ? " (also remove)" : ""}`, `${action} this user as an owner of the published skill.`);
add("skill token ls", "skill token ls --json", "List registry token metadata only (also list)");
external("skill token create", "omp skill token create prints a new bearer credential. Run it privately in your terminal.");
add("skill token revoke", "skill token revoke $tokenId", "Revoke by registry token ID, not its value (also rm)", "Revoke this registry token by its metadata ID.");
add("ssh list", "ssh list --json", "List configured host metadata");
add("ssh add", "ssh add $name --host $hostname --scope $scope", "Save an SSH host", "Save this host in the selected project or user SSH configuration.");
add("ssh add · identity file", "ssh add $name --host $hostname --scope $scope --user $user --port $port --key $file", "Configure SSH using a key path (not key contents)", "Save this host, user, port and identity file path in the selected scope. OMP receives the path, never key contents.");
add("ssh remove", "ssh remove $name --scope $scope", "Remove an SSH host", "Remove the named SSH host from the selected scope.");
add("ttsr list", "ttsr list --json", "List active Time-Traveling Stream Rules");
add("ttsr test", "ttsr test --file $file --json", "Test a selected snippet file against loaded rules");
add("ttsr test · one rule", "ttsr test --rule $rule --file $file --source $source --json", "Test a rule in isolation");
add("ttsr scan", "ttsr scan $dir --json", "Scan a selected directory for matching rules");
external("setup · onboarding", "omp setup opens the interactive onboarding wizard. Choose an explicit component below for a one-shot install/check.");
for (const component of ["python", "speech"]) {
  add(`setup ${component} · check`, `setup ${component} --check --json`, "Check dependency status only");
  if (component === "speech") add("setup speech", "setup speech", "Install configured speech components", "Download speech dependencies for the models selected by OMP.");
}
add("tiny-models list", "tiny-models list --json", "List tiny local models and download status");
add("tiny-models download", "tiny-models download $model --json", "Download a model (or all)", "Download the specified local model weights into OMP’s model cache.");
add("update · check", "update --check", "Check for an update without installing");
for (const flag of ["", " --stable", " --canary"]) add(`update${flag ? ` · ${flag.slice(3)}` : ""}`, `update${flag}`, "Update OMP installation", "Update the installed OMP software using its native updater and selected release channel.");
add("update · plugins", "update --plugins", "Update installed marketplace plugins, not OMP", "Upgrade all outdated marketplace plugins across installed scopes; packages can run code.");
for (const action of ["status", "doctor"]) add(`images ${action}`, `images ${action} --json`, "Inspect image publication backend health");
add("images probe", "images probe --json", "Probe external image health", "Contact the configured image publication backends to test reachability.");
for (const all of [false, true]) for (const apply of [false, true]) add(`images purge · ${all ? "all" : "expired"} ${apply ? "delete" : "preview"}`, `images purge${all ? " --all" : ""}${apply ? " --apply" : ""} --json`, "Manage published image cache", apply ? `Delete ${all ? "all" : "expired"} image cache entries.` : undefined);

add("update · check plugins", "update --plugins --check", "Preview available plugin updates without installing");
group = "Accounts, credentials and usage";
external("auth export/import/key", "These commands transfer raw credentials or show/replace the master encryption key. Use omp auth in a private terminal.");
external("login", "Use OMP’s sign-in action or omp login in a terminal for provider OAuth; do not enter keys in Operator Actions.");
for (const action of ["status", "list"]) add(`auth-broker ${action}`, `auth-broker ${action} --json`, "Broker status or provider metadata only");
external("auth-broker serve/login/token/import/migrate", "These start a persistent credential vault, perform OAuth, transfer credentials, or reveal bearer tokens. Run omp auth-broker on the broker host.");
add("auth-broker logout", "auth-broker logout $provider", "Remove credentials for a named provider", "Remove the selected provider’s stored credentials on this host.");
add("auth-gateway status", "auth-gateway status --json", "Inspect local gateway and broker status");
for (const strict of [false, true]) add(`auth-gateway check${strict ? " · strict" : ""}`, `auth-gateway check${strict ? " --strict" : ""} --json`, "Check broker credentials", strict ? "Send a real chat-completion probe for each credential; quota is consumed." : "Contact providers to check the broker’s credentials.");
external("auth-gateway serve/stdio/token", "Persistent HTTP proxy, parent-owned stdio protocol or bearer-token output: run omp auth-gateway on the gateway host.");
add("secrets list", "secrets list", "List secret names and dates, never their values");
add("secrets rename", "secrets rename $name $newName", "Rename a stored secret", "Rename this stored secret without revealing its value.");
add("secrets rm", "secrets rm $name", "Remove a named secret (also delete)", "Delete this named secret from the profile’s store.");
external("secrets add/set", "omp secrets add requires masked terminal input or private stdin. Never put a value in a picker or command argument.");
add("token · list accounts", "token $provider --list", "List OAuth account identities only");
external("token · extract/refresh", "omp token prints the actual API key or OAuth token. Extract credentials only in a private terminal.");
add("usage", "usage --json --redact", "Read live usage limits with account IDs redacted");
add("usage accounts", "usage accounts --json", "List provider/account identity keys, not credentials");
add("usage history", "usage --history --days $days --json --redact", "Read saved usage history");
add("usage clients", "usage clients --days $days --json", "Read recorded per-client token burn");
add("usage reset · list", "usage reset --json --redact", "List saved resets without consuming one");
add("usage reset · spend", "usage reset $account --json", "Spend one account’s saved reset", "Spend one saved rate-limit reset on the identified provider/credential ID. This cannot be undone.");
add("usage invalidate", "usage invalidate --provider $provider", "Invalidate cached provider usage", "Drop cached reports for this provider.");
add("dry-balance", "dry-balance --json", "Simulate configured account balancing (no live benchmark)");
add("dry-balance · bench", "dry-balance --model $model --bench --json", "Benchmark across OAuth accounts", "Send one live billed benchmark request per OAuth account for this model.");
add("stats", "stats --json", "Read native usage statistics without starting a dashboard");
add("stats predictions", "stats --predictions --json", "Read logged composer prediction acceptance");
add("stats · summary", "stats --summary", "Read the native text summary without starting a dashboard");
external("stats · dashboard", "omp stats without --json/--summary starts a persistent browser dashboard. Start it explicitly from your terminal when wanted.");

add("usage · provider", "usage --provider $provider --json --redact", "Read live limits for one provider");
add("usage invalidate · all", "usage invalidate", "Drop all cached provider reports", "Invalidate usage reports for every provider in this profile.");
group = "Workspace, diagnostics and maintenance";
add("worktree list", "worktree list --json", "List managed worktrees");
add("worktree add", "worktree add $newPath", "Add a worktree at a new path", "Create a linked worktree or clone at the selected path.");
add("worktree add · branch", "worktree add -b $branch $newPath $revision", "Add a worktree on a new branch", "Create a new branch and worktree at this revision.");
add("worktree add · detach", "worktree add --detach $newPath $revision", "Add a detached worktree", "Create a detached worktree at this path and revision.");
add("worktree add · reset branch", "worktree add --force-branch $branch $newPath $revision", "Create or reset a branch at a revision", "Create a worktree and reset the named branch to this revision; existing branch history may be displaced.");
for (const all of [false, true]) for (const dry of [true, false]) add(`worktree clear · ${all ? "all" : "stale"} ${dry ? "preview" : "remove"}`, `worktree clear${all ? " --all" : ""}${dry ? " --dry-run" : ""} --json`, "Inspect or remove managed worktrees", dry ? undefined : `Remove managed worktrees${all ? ", including live entries" : " eligible for cleanup"}.`);
add("commit · preview", "commit --dry-run", "Preview with OMP’s commit agent", "Send workspace changes to the configured model to preview a commit. Provider costs can apply.");
add("commit", "commit", "Commit using OMP’s agent", "Send changes to the model, write changelogs and create Git commits. Provider costs can apply.");
add("commit · push", "commit --push", "Commit and push changes", "Send changes to the model, write changelogs, commit and push to the configured Git remote.");
add("cleanse", "cleanse $query --all --agents 1", "Run all discovered checkers with one fixing agent", "Run project diagnostic commands and a billed model agent that can edit the workspace.");
add("compress", "compress $file --out $save", "Compress a text file with a model", "Send the selected file to the configured model and write its accepted condensed text to the destination.");
for (const action of ["profile", "report", "memory"]) add(`debug ${action}`, `debug ${action} $pid --json`, "Collect diagnostics from a running OMP instance", `Signal the selected OMP PID to collect ${action} diagnostics; OMP can write private process reports.`);
for (const kind of ["", "blobs", "archive", "wal", "stale", "compress", "strip"]) for (const apply of [false, true]) add(`gc · ${kind || "configured"} ${apply ? "apply" : "preview"}`, `gc${kind ? ` --${kind}` : ""}${apply ? " --apply" : ""} --json`, "Storage maintenance", apply ? `Apply ${kind || "configured"} garbage collection to the profile’s storage; data may be rewritten or deleted.` : undefined);
add("grievances list", "grievances list --json", "Read recent reported issues");
add("grievances clean", "grievances clean --id $number", "Delete one issue", "Delete this saved grievance ID.");
add("grievances clean · tool", "grievances clean --tool $name", "Delete a tool’s issues", "Delete saved grievances for the named tool.");
add("grievances clean · all", "grievances clean --all", "Clear stored issues", "Delete all saved grievances.");
add("grievances push", "grievances push --json", "Publish saved grievances", "Push saved grievance reports to the configured upstream endpoint, overriding automatic submission consent; reports may contain private diagnostics.");
add("ps list", "ps list --json", "Inspect background units without starting a monitor");
add("ps list · all", "ps list --all --json", "List units across projects and sessions");
for (const action of ["info", "logs", "stop", "kill", "restart"]) add(`ps ${action}`, `ps ${action} $unit${action === "logs" ? " --lines 100" : action === "info" ? "" : " --json"}`, "Address a specific supervised background unit", `${action} the selected background unit via OMP’s process daemon${action === "logs" || action === "info" ? "; the result can include private command or process output" : ""}.`);
add("ps mode", "ps mode $unit $unitMode --json", "Set unit persistence mode", "Change the lifetime policy of this background unit.");
add("ps send · signal", "ps send $unit --signal $signal --json", "Send a fixed process signal", "Deliver this signal to the specified background unit.");
external("ps send · stdin / logs --follow", "Use a terminal to send arbitrary input to a process or follow an unbounded log. This picker never bridges shell stdin.");
add("grep", "grep $query $dir --limit 50", "Search a directory using OMP’s grep tool");
add("find", "find $query $dir --json", "Search for implementing files", "Allow OMP semantic search to send workspace content to configured providers; costs can apply.");
add("search", "search $query --compact", "Search the web using the configured provider", "Send this query to the configured web search provider; costs can apply.");
add("toks", "toks $file --json", "Count file tokens with embedded tokenizers");
add("toks · text", "toks $message --json", "Count tokens in text (OMP reads a matching file path if present)");

group = "Collaboration, recordings and services";
add("collab list", "collab list --json", "List active local hosts without exposing URLs");
for (const view of [true, false]) add(`collab link · ${view ? "view" : "control"}`, `collab link $instance${view ? " --view" : ""}`, "Obtain a capability for a specific host", `Request a private ${view ? "view-only" : "control"} link for this instance. A separate Copy action is required to reveal it.`, "link");
external("join", "omp join needs a private capability link and starts an interactive collaboration client. Use the native join action or your terminal.");
for (const action of ["install", "sync"]) add(`browser-relay ${action}`, `browser-relay ${action}`, "Manage browser relay integration", action === "install" ? "Install the extension and native host in your browser profile. If registering it requires closing Chrome, OMP can forcibly quit and restart the browser; unsaved work may be lost. Choose manual steps to avoid this." : "Sync installed extension files in registered browser directories.");
add("browser-relay install · manual steps", "browser-relay install --no-chrome", "Prepare files and print Chrome setup instructions", "Install OMP’s relay files and native messaging host. Skip unattended Chrome extension registration; OMP prints manual steps.");
external("browser-relay native-host", "Chrome starts the messaging host with its native protocol. It is not a user-invoked one-shot command.");
external("browser-relay chill", "OMP 19.4.8: run omp browser-relay chill from your terminal only if you intend to restart the default Chromium browser (or start it if closed), restore its tabs and hide the extension debugging notice. This affects the whole browser, not just this workspace.");
external("stream", "omp stream broadcasts local session screens and chat publicly until stopped, including in --no-tui mode. Start and supervise the broadcast in your terminal.");
add("clip", "clip $file", "Publish a recording as a public clip", "Upload this recording to the configured public live channel. Its contents will be publicly accessible.");
external("play", "omp play owns the terminal and consumes replay control keys. Play the recording in a terminal.");
add("say · play", "say --file $file", "Speak a selected text file", "Load OMP’s local TTS engine and play the selected text through this host’s speakers.");
add("say · save", "say --file $file --out $save", "Synthesize a WAV file", "Run local TTS and write the selected text as a WAV file at the destination.");

group = "Other clients, terminals and benchmarks";
external("acp", "omp acp is a persistent Agent Client Protocol server on stdio; start it from its owning ACP client.");
external("git", "omp git is a fullscreen diff/staging/commit UI; run it in a terminal.");
for (const name of ["shell", "zsh", "bash", "sh"]) external(name, `omp ${name} runs a shell and accepts unrestricted commands. Use it directly in a terminal, never through the sidebar.`);
add("gallery", "gallery --plain", "Render deterministic previews with no terminal controls");
add("gallery · tool", "gallery --tool $name --plain", "Preview one native tool renderer");
add("gallery · screenshot", "gallery --screenshot --out $save", "Write a renderer screenshot", "Render the gallery with VHS into image files at the selected output path.");
for (const command of ["bench", "if-bench", "wm-bench", "size-bench"]) add(command, `${command} $model --json`, "Run a selected model benchmark with JSON output", "Send repeated billed provider requests to benchmark this model. Cancellation does not refund requests already sent.");
for (const mode of ["detailed", "cache"]) add(`bench · ${mode}`, `bench $model --${mode} --json`, "Benchmark load or prompt caching", `Run the ${mode} benchmark using repeated billed requests for this model.`);
export const operatorRoutes: readonly OperatorRoute[] = routes;

export const fieldChoices: Readonly<Record<string, readonly string[] | undefined>> = {
  shell: ["bash", "zsh", "fish"], source: ["text", "tool", "thinking"], scope: ["project", "user"],
  bump: ["patch", "minor", "major"], unitMode: ["persist", "session", "detached"], signal: ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGKILL"],
  // config get explicitly *unmasks* credential settings; config set echoes values and may configure shell hooks.
  // Setting names themselves are supplied by the pinned CLI’s redacted config list below.
  helpCommand: [...new Set(routes.flatMap(r => r.template?.[0] && /^[a-z]/.test(r.template[0]) ? [r.template[0]] : [])), "acp", "auth", "git", "join", "launch", "login", "play", "predict", "stream"].sort(),
};
export function validOperand(name: string, value: string): boolean {
  if (!value.trim() || value.length > 8192 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value)) return false;
  if (name !== 'leaseId' && value.trimStart().startsWith('-')) return false;
  const choices = fieldChoices[name];
  if (name === "setting") return /^[\w.-]+$/.test(value);
  if (choices) return choices.includes(value);
  if (["pid", "number", "days"].includes(name)) return /^[1-9]\d{0,8}$/.test(value);
  if (name === "port") return /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535;
  if (name === "account") return /^(?:codex|claude|anthropic|openai-codex)\/\d+$/.test(value);
  if (name === "marketPlugin") return /^[\w.-]+@[\w.-]+$/.test(value);
  if (name === "spec" || name === "rangeSpec") {
    const match = /^@[a-z0-9][a-z0-9_]{2,31}\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:@(.+))?$/.exec(value);
    return !!match && match[1].length <= 64 && (!match[2] || (name === "rangeSpec" ? /^[\w. +*^~<>=|-]+$/ : /^[\w.+^~*-]+$/).test(match[2]));
  }
  if (name === "hostname") return /^[a-zA-Z0-9:.\[\]_-]+$/.test(value);
  if (name === "key") return /^[\w.-]+$/.test(value);
  if (name === "name" && /:\/\/[^/]*@/.test(value)) return false; // no credentials in source URLs
  return true;
}

// Mirror the global profile/overlay value-consumption rule, not the launch argv.
// --system-prompt --profile work must not interpret the prompt as a profile flag.
const launchValue = new Set("--cwd --fork --provider --model --smol --slow --preset --prewalk-into --plan-yolo-into --api-key --system-prompt --system-prompt-template --append-system-prompt --agent-name --provider-session-id --prompt-cache-key --session-dir --session-id --export --add-dir --hook --skill --extension -e --trusted-extension --plugin-dir --mode --goal --max-time --warn-cost --max-cost --service-tier --spinner-interval --max-fps --motion --prepaint --models --tools --thinking --skills --only-mcp --approval-mode".split(" "));
export interface CliScope {
  profile?: string; overlays: readonly string[]; noExtensions?: boolean;
  envConfigFiles?: string; agentOverride?: string; launchCwd?: string;
  unrepresentableEnvOverlay?: boolean; unknownShareOverlays?: Promise<boolean>;
}
// OMP's leading-tilde grammar and launch cwd, before any later session /cd.
function overlayPath(cwd: string, f: string) {
  const home = homedir();
  return path.resolve(cwd, f === "~" ? home : /^~[\\/]/.test(f) ? home + f.slice(1) : f.startsWith("~") ? path.join(home, f.slice(1)) : f);
}
export function captureCliScope(cwd: string, launch?: {profile?: string; extraArgs?: readonly string[]}): CliScope {
  const config = launch ? undefined : vscode.workspace.getConfiguration("ompChatExtend", vscode.Uri.file(cwd));
  const args = launch?.extraArgs ?? config?.get<string[]>("extraArgs", []) ?? [];
  let profile = (launch?.profile || config?.get<string>("profile") || (process.env.OMP_PROFILE ?? process.env.PI_PROFILE))?.trim() || undefined;
  let noExtensions = false;
  const overlays: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (launchValue.has(arg)) { i++; continue; }
    if (arg === "--no-extensions") { noExtensions = true; continue; }
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag !== "--profile" && flag !== "--config" && flag !== "--alias") continue;
    if (flag === "--alias") throw new Error("Remove --alias from session arguments: it creates a shell shortcut instead of selecting a profile.");
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (!value || value.startsWith("-") || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid ${flag} in OMP session arguments.`);
    if (flag === "--profile") profile = value.trim(); else overlays.push(overlayPath(cwd, value));
  }
  const rawEnv = process.env.PI_CONFIG_FILES;
  const envFiles = rawEnv?.split(path.delimiter).filter(Boolean).map(file => overlayPath(cwd,file));
  const override = (!profile || profile === "default") && process.env.PI_CODING_AGENT_DIR;
  const scope: CliScope = { profile, overlays, noExtensions, launchCwd:cwd, envConfigFiles:envFiles?.join(path.delimiter) || rawEnv,
    unrepresentableEnvOverlay:envFiles?.some(file => file.includes(path.delimiter)), agentOverride:override ? path.resolve(cwd,override) : undefined };
  if (launch && !rawEnv) scope.unknownShareOverlays = hasNativeDotenv(cwd,scope);
  return scope;
}
export function decodeSessionLease(value: unknown): { held: string[]; unknown: string[] } {
  const report = value as {held?: unknown; unknown?: unknown} | null;
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === "string");
  if (!report || !strings(report.held) || !strings(report.unknown)) throw new Error("OMP returned an invalid lease report.");
  return { held: report.held, unknown: report.unknown };
}
function matches(template: readonly string[], argv: readonly string[]) {
  return template.length === argv.length && template.every((word, i) => word.startsWith("$") ? validOperand(word.slice(1), argv[i]) : argv[i] === word);
}
// Same host transport serves the session browser. Its IDs/URIs are literal operands;
// no client message selects one of these templates or supplies a program or flags.
// The 19.4.5 and .6 parser/handlers were individually audited for these exact
// recovery shapes. In particular, `read` is not generally a pure operation:
// other schemes can invoke tools or start services. Never admit prefixes or paths.
const savedId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function historicalRecovery(argv: readonly string[]) {
  switch (argv[0]) {
    case "__complete": return argv.length === 2 && argv[1] === "sessions";
    case "session": return argv.length > 4 && argv[1] === "lease" && argv[2] === "--json" && argv[3] === "--" && argv.slice(4).every(id => savedId.test(id));
    case "render": return argv.length === 3 && savedId.test(argv[1]) && argv[2] === "--plain";
    case "read": {
      if (argv.length !== 2 || !argv[1].startsWith("session://")) return false;
      const target = argv[1].slice("session://".length);
      const query = "?turns=-3,-1&detail=brief&budget=4000";
      return target === "" || (target.endsWith(query) && savedId.test(target.slice(0, -query.length)));
    }
    default: return false;
  }
}
const historyTemplates = [["__complete", "sessions", "--", "$prefix"], ["render", "$id", "--plain"], ["render", "--plain", "$id"], ["read", "$uri"], ["usage", "--json"]];
function admitted(argv: readonly string[]) {
  // Direct file chosen by an operator or verified catalog snapshot only. Never
  // let the publication command perform a second, ambiguous ID/prefix lookup.
  if (argv[0] === "share" && (!argv[1] || !path.isAbsolute(argv[1]) || !argv[1].endsWith(".jsonl"))) return false;
  if (argv.length === 4 && argv[0] === "render" && savedId.test(argv[1]) && argv[2] === "--quiet" && argv[3] === "--timing") return true;
  return routes.some(route => route.template && matches(route.template, argv)) || historyTemplates.some(t => matches(t, argv)) ||
    (argv[0] === "session" && argv[1] === "lease" && argv[2] === "--json" && argv[3] === "--" && argv.length > 4 && argv.length <= 260 && argv.slice(4).every(id => validOperand("leaseId", id)));
}
interface CliOutput { stdout: string; stderr: string }
function execute(executable: string, argv: readonly string[], cwd: string, signal: AbortSignal | undefined, limit: number, timeout: number, env?: NodeJS.ProcessEnv, stdoutFd?: number): Promise<CliOutput> {
  return new Promise((resolve, reject) => {
    if (!vscode.workspace.isTrusted) throw new Error("OMP CLI requires a trusted workspace.");
    if (signal?.aborted) throw new Error("OMP operation cancelled.");
    // Own a POSIX process group. On Windows taskkill targets only our child tree.
    const child = spawn(executable, argv, {cwd, env, detached:process.platform !== "win32", shell:false, windowsHide:true, stdio:["ignore", stdoutFd ?? "pipe", "pipe"]});
    let done = false, bytes = 0, failure: string | undefined, termination: Promise<void> | undefined;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const abort = () => fail("OMP operation cancelled. Already-applied effects were not rolled back.");
    const timer = setTimeout(() => fail("OMP operation timed out. Its outcome may be unknown; it was not retried."), timeout);
    function finish() { done = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    function fail(message: string) {
      if (done || failure) return;
      failure = message;
      if (!child.pid) return; // spawn error still emits close
      if (process.platform !== "win32") {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") failure = "Could not terminate all owned OMP processes. Check the operation before retrying."; }
      } else {
        const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
        termination = new Promise<void>(resolveKill => {
          const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {shell:false, windowsHide:true, stdio:"ignore"});
          const fallback = () => { failure = "Could not verify termination of the OMP process tree. Check for continued effects before retrying."; child.kill("SIGKILL"); };
          killer.once("error", fallback); killer.once("close", code => { if (code !== 0) fallback(); resolveKill(); });
        });
      }
    }
    function collect(dest: Buffer[], chunk: Buffer) {
      if (done || failure) return;
      bytes += chunk.length;
      if (bytes > limit) fail(`OMP exceeded the ${limit} byte report limit. No partial result was returned.`); else dest.push(chunk);
    }
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk)); child.stderr!.on("data", (chunk: Buffer) => collect(stderr, chunk));
    signal?.addEventListener("abort", abort, {once:true});
    child.on("error", (err: NodeJS.ErrnoException) => fail(err.code === "ENOENT" ? "OMP executable or workspace not found." : "Could not run the configured OMP executable."));
    child.on("close", async (status, killed) => {
      if (done) return;
      finish();
      if (termination) await termination;
      if (failure) { reject(new Error(failure)); return; }
      if (status !== 0) {
        // Raw stdout/stderr can contain capabilities, credential values, argv or provider bodies.
        let reason = "";
        if (argv.includes("--json")) try {
          const { reason: r } = JSON.parse(Buffer.concat(stdout).toString("utf8"));
          if (["not_configured", "token_missing", "broker_unavailable"].includes(r)) reason = `: ${r}`;
        } catch { /* Most commands do not emit a JSON error envelope. */ }
        if (!reason) {
          const diagnostic = Buffer.concat(stderr).toString("utf8");
          if (/No (?:OAuth accounts|credentials) found/i.test(diagnostic)) reason = ": no matching stored credentials";
          else if (/refusing to publish: remove them/.test(diagnostic)) reason = ": OMP detected possible secrets and refused publication";
          else if (/No usage data|No per-client usage recorded/i.test(diagnostic)) reason = ": no usage data available";
          else if (/no active Collab host matches/i.test(diagnostic)) reason = ": no matching active collaboration host";
          else if (/Session .+ not found/.test(diagnostic)) reason = ": session not found";
          else if (/not configured/i.test(diagnostic)) reason = ": required service or component not configured";
          else if (/ambiguous/i.test(diagnostic)) reason = ": ambiguous target; choose its full identifier or specify the scope";
          else if (argv.includes("setup") && argv.includes("--check")) reason = ": a required component is unavailable";
        }
        reject(new Error(`OMP exited ${status === null ? `on signal ${killed ?? "unknown"}` : `with code ${status}`}${reason}. Its effects may already have occurred. No retry was made.`));
      } else resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
}
const settingTypes = new WeakMap<CliScope, ReadonlyMap<string, string>>();
/** Read only scalar setting metadata. `config get` itself does NOT redact credentials. */
export async function editableSettings(executable: string, cwd: string, scope: CliScope, signal?: AbortSignal) {
  const cached = settingTypes.get(scope);
  if (cached) return cached;
  const {stdout} = await runOmpCli(executable, ["config", "list", "--json"], cwd, signal, scope);
  let data: unknown;
  try { data = JSON.parse(stdout); } catch { /* Report an error without leaking config values. */ }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid setting metadata from OMP.");
  const types = new Map<string, string>();
  for (const [name, entry] of Object.entries(data)) {
    if (entry && !entry.redacted && ["number", "boolean", "enum"].includes(entry.type)) types.set(name, entry.type);
  }
  settingTypes.set(scope, types);
  return types;
}
export async function runOmpCli(executable: string, argv: readonly string[], cwd: string, signal?: AbortSignal, scope = captureCliScope(cwd)): Promise<CliOutput> {
  if (!admitted(argv)) throw new Error("Unknown or unsafe OMP operator action. No process was started.");
  // Recheck on demand, including after updates. An unknown verb on an older OMP is a model prompt.
  if (argv[0] === "config" && (argv[1] === "get" || argv[1] === "set")) {
    const type = (await editableSettings(executable, cwd, scope, signal)).get(argv[2]);
    if (!type) throw new Error("This setting may contain private values or commands; manage it in a private terminal.");
    if (argv[1] === "set" && (type === "boolean" ? !["true", "false"].includes(argv[3]) : type === "number" ? !Number.isFinite(Number(argv[3])) : !/^[\w.-]{1,128}$/.test(argv[3]))) throw new Error(`Expected a ${type} setting value.`);
  }
  await checkVersion(executable, argv, cwd, signal);
  if (scope.unrepresentableEnvOverlay && ["share","models","usage","dry-balance","config"].includes(argv[0])) throw new Error("Cannot reproduce the session’s environment overlay paths. No operation was submitted.");
  const base = launchEnvironment(scope);
  const env = argv[0] === "share" ? await shareEnvironment(cwd, scope, base) : base;
  return execute(executable, scopedArgv(argv, scope), cwd, signal, argv[0] === "render" ? 8 * 1024 * 1024 : 2 * 1024 * 1024, 180_000, env);
}

export function scopedArgv(argv: readonly string[], scope: CliScope): string[] {
  const args = scope.profile ? ["--profile", scope.profile, ...argv] : [...argv];
  if ((argv[0] === "config" && ["get", "list"].includes(argv[1])) || argv[0] === "models" || argv[0] === "dry-balance") for (const overlay of scope.overlays) args.push("--config", overlay);
  if (scope.noExtensions && (argv[0] === "models" || argv[0] === "usage")) args.push("--no-extensions");
  return args;
}

function launchEnvironment(scope: CliScope): NodeJS.ProcessEnv {
  const live = process.env;
  const defaultProfile = !scope.profile || scope.profile === "default";
  if (!("envConfigFiles" in scope) || (live.PI_CONFIG_FILES === scope.envConfigFiles &&
      (!defaultProfile || (live.PI_CODING_AGENT_DIR === scope.agentOverride && !(live.OMP_PROFILE ?? live.PI_PROFILE))))) return live;
  // A running tab is bound to its captured launch, not to a newly selected
  // default profile or agent store. Named profiles always have an explicit argv.
  return {...live, PI_CONFIG_FILES:scope.envConfigFiles, ...(defaultProfile ? {OMP_PROFILE:"", PI_CODING_AGENT_DIR:scope.agentOverride} : {})};
}

async function checkVersion(executable: string, argv: readonly string[], cwd: string, signal?: AbortSignal) {
  const release = (await execute(executable, ["--version"], cwd, signal, 4096, 12_000)).stdout.trim();
  if (release !== "omp/19.4.7" && release !== "omp/19.4.8" && !((release === "omp/19.4.5" || release === "omp/19.4.6") && historicalRecovery(argv))) {
    throw new Error("This operation requires an audited OMP release: 19.4.7 or 19.4.8. Only saved-session recovery is available on 19.4.5 and 19.4.6; no operation was submitted.");
  }
}

// Native /share passes the effective config files in PI_CONFIG_FILES. Saved
// share reads them against the transcript's cwd, not necessarily the launch cwd.
async function hasNativeDotenv(cwd: string, scope: CliScope): Promise<boolean> {
  // Do not read private dotenv files into the host or silently shadow overlays
  // OMP's bootstrap may obtain from them. Pin uncertainty at session launch.
  const home = homedir(), root = path.join(home, process.env.PI_CONFIG_DIR || ".omp");
  const named = scope.profile && scope.profile !== "default";
  const config = named ? path.join(root, "profiles", scope.profile!) : root;
  const agent = !named && scope.agentOverride ? scope.agentOverride : path.join(config, "agent");
  const mode = process.env.NODE_ENV || "development";
  const candidates = new Set([path.join(home,".env"),path.join(config,".env"),path.join(agent,".env"),...[".env",".env.local",`.env.${mode}`,`.env.${mode}.local`].map(f => path.join(cwd,f))]);
  for (const file of candidates) {
    try { await lstat(file); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; }
    return true;
  }
  return false;
}
async function shareEnvironment(cwd: string, scope: CliScope, base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const inherited = base.PI_CONFIG_FILES, launchCwd = scope.launchCwd ?? cwd;
  if (!inherited && await (scope.unknownShareOverlays ?? hasNativeDotenv(launchCwd,scope))) {
    throw new Error("Cannot verify the saved share’s effective config overlays in this dotenv environment. Use the live session’s native /share. Nothing was uploaded.");
  }
  const files = [...(inherited?.split(path.delimiter).filter(Boolean) ?? []), ...scope.overlays].map(f => {
    const absolute = overlayPath(launchCwd, f);
    if (absolute.includes(path.delimiter)) throw new Error("An overlay path cannot be represented by OMP’s share command. Nothing was uploaded.");
    return absolute;
  });
  // Nonempty empty-list sentinel prevents a changed cwd's dotenv from adding
  // paths when the original launch had none (native split/filter yields []).
  // On an existing private snapshot only: the native non-terminal client origin
  // suppresses recording the temporary file as the next terminal resume target.
  return {...base, PI_CONFIG_FILES:files.join(path.delimiter) || path.delimiter, PI_SESSION_ORIGIN:"chrome"};
}

/** Save exactly one named transcript; OMP never receives the destination path. */
export async function renderOmpToFile(executable: string, id: string, cwd: string, outputPath: string, scope: CliScope, signal?: AbortSignal): Promise<void> {
  if (!savedId.test(id) || !path.isAbsolute(outputPath)) throw new Error("A full saved session ID and absolute destination are required.");
  const argv = ["render", id, "--plain"];
  await checkVersion(executable, argv, cwd, signal);
  const tmp = path.join(path.dirname(outputPath), `.omp-render-${randomUUID()}`);
  const file = await open(tmp, "wx", 0o600);
  try {
    try { await execute(executable, scopedArgv(argv, scope), cwd, signal, 256*1024, 180_000, launchEnvironment(scope), file.fd); }
    finally { await file.close(); }
    if (signal?.aborted || !vscode.workspace.isTrusted) throw new Error("Transcript export cancelled.");
    await rename(tmp, outputPath);
  } finally { await rm(tmp,{force:true}); }
}
