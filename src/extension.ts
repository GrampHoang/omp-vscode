import * as vscode from "vscode";
import { ChatViewProvider } from "./chat/chatViewProvider";
import { disposeErrorLog, initErrorLog, showErrorLog } from "./omp/errorLog";
import { type OpenSessionsState, TabManager } from "./omp/tabManager";
import { terminalCapture } from "./omp/terminalCapture";
import { disposeToolFileLog, showToolFileLog } from "./omp/toolFileLog";

function workspaceCwd(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath ?? process.cwd();
}

const OPEN_SESSIONS_KEY = "ompChatExtend.openSessions";
const LEGACY_LAST_SESSION_KEY = "ompChatExtend.lastSessionId";
let stopSessions: (() => Promise<void>) | undefined;

function readOpenSessions(context: vscode.ExtensionContext): OpenSessionsState | undefined {
  const saved = context.workspaceState.get<OpenSessionsState>(OPEN_SESSIONS_KEY);
  const rawIds = saved?.sessionIds ?? [];
  const sessionIds: string[] = [];
  const titles: string[] = [];
  const cwds: string[] = [];
  const pendingFiles: (string | null)[] = [];
  for (let i = 0; i < rawIds.length; i += 1) {
    const id = rawIds[i];
    if (typeof id !== "string") continue;
    sessionIds.push(id.trim());
    titles.push(saved?.titles?.[i]?.trim() || "New chat");
    cwds.push(saved?.cwds?.[i] || workspaceCwd());
    pendingFiles.push(saved?.pendingFiles?.[i] ?? null);
  }
  if (sessionIds.length > 0) {
    return {
      sessionIds,
      titles,
      cwds,
      pendingFiles,
      activeIndex: Math.min(Math.max(saved?.activeIndex ?? 0, 0), sessionIds.length - 1),
    };
  }

  // Migrate the older single-session key so existing workspaces keep restoring.
  const legacy = context.workspaceState.get<string>(LEGACY_LAST_SESSION_KEY);
  if (legacy?.trim()) {
    return { sessionIds: [legacy.trim()], titles: ["New chat"], activeIndex: 0 };
  }
  return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  initErrorLog(context);
  terminalCapture.start();
  context.subscriptions.push(terminalCapture);

  const openSessionsStore = {
    get(): OpenSessionsState | undefined {
      return readOpenSessions(context);
    },
    set(state: OpenSessionsState): void {
      void context.workspaceState.update(OPEN_SESSIONS_KEY, state);
      // Clear legacy key once the multi-session format is written.
      void context.workspaceState.update(LEGACY_LAST_SESSION_KEY, undefined);
    },
  };
  const sessions = new TabManager(workspaceCwd, openSessionsStore);
  let stopping: Promise<void> | undefined;
  stopSessions = () => stopping ??= sessions.dispose();
  const provider = new ChatViewProvider(
    context.extensionUri,
    sessions,
    context.globalStorageUri,
    context.workspaceState,
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.open", async () => {
      await vscode.commands.executeCommand("ompChatExtend.sidebar.focus");
    }),
  );
  for (const [command, run] of [
    ["operatorActions", () => provider.operatorActions()],
    ["sessionActions", () => provider.sessionActions()],
    ["sessionHistory", () => provider.historyActions()],
    ["voice", () => provider.voiceActions()],
  ] as const) {
    context.subscriptions.push(vscode.commands.registerCommand(`ompChatExtend.${command}`, run));
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.showToolLog", () => {
      showToolFileLog();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.showErrorLog", () => {
      showErrorLog();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.newChat", async () => {
      await provider.newChat();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.stop", () => {
      provider.stop();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.restartSession", async () => {
      await provider.restart();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.attachFiles", async () => {
      await provider.attachFiles();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.attachFolder", async () => {
      await provider.attachFolder();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.attachMenu", async () => {
      await provider.showAttachMenu();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.toggleCollapseAll", () => {
      provider.toggleCollapseAll();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.toggleThinkingVisibility", async () => {
      await provider.toggleThinkingVisibility();
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.toggleTerminalVisibility", async () => {
      await provider.toggleTerminalVisibility();
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ompChatExtend.attachExplorer",
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const selected = uris?.length ? uris : uri ? [uri] : [];
        if (!selected.length) {
          await provider.attachFiles();
          return;
        }
        await provider.attachPaths(selected.map((item) => item.fsPath));
      },
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ompChatExtend.attachTerminal", async () => {
      await provider.attachTerminal();
    }),
  );

  for (const [command, kind] of [["sendSelection", "selection"], ["attachCurrentFile", "current"]] as const) {
    context.subscriptions.push(vscode.commands.registerCommand(`ompChatExtend.${command}`, () => provider.attachEditor(kind)));
  }

  context.subscriptions.push(provider);
  context.subscriptions.push({
    dispose: () => {
      void stopSessions?.();
      disposeToolFileLog();
      disposeErrorLog();
    },
  });

}

export async function deactivate(): Promise<void> {
  await stopSessions?.();
}
