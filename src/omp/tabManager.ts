import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { cleanChatTitle, titleFromUserText } from "./chatTitle";
import { type SessionIdStore, SessionManager } from "./sessionManager";
import type {
  Attachment,
  ChatMessage,
  OmpClientOptions,
  SessionStatus,
  OmpRpcEvent,
  SessionChange,
} from "./types";

export interface ChatTabInfo {
  id: string;
  title: string;
  busy: boolean;
  status: SessionStatus["state"];
}

export interface OpenSessionsState {
  sessionIds: string[];
  titles?: string[];
  cwds?: string[];
  pendingFiles?: (string | null)[];
  activeIndex: number;
}

export interface OpenSessionsStore {
  get(): OpenSessionsState | undefined;
  set(state: OpenSessionsState): void;
}

interface TabRecord {
  id: string;
  title: string;
  session: SessionManager;
  subscription: vscode.Disposable;
  wireSubscription: vscode.Disposable;
}

function titleFromMessages(messages: ChatMessage[]): string | undefined {
  const firstUser = messages.find((m) => m.role === "user");
  if (!firstUser) {
    return undefined;
  }
  const textPart = firstUser.parts.find((p) => p.kind === "text");
  if (!textPart || textPart.kind !== "text") {
    return undefined;
  }
  return titleFromUserText(textPart.text) || "New chat";
}

export class TabManager {
  private readonly tabs = new Map<string, TabRecord>();
  private readonly tabSessionIds = new Map<string, string>();
  private readonly tabTitles = new Map<string, string>();
  /** Tabs whose title was set by the user — do not overwrite with agent titles. */
  private readonly manualTitles = new Set<string>();
  private order: string[] = [];
  private activeId = "";
  private readonly _onDidChange = new vscode.EventEmitter<{
    tabId: string;
    change: SessionChange;
  }>();
  private readonly _onWireEvent = new vscode.EventEmitter<{
    tabId: string;
    session: SessionManager;
    event: OmpRpcEvent;
  }>();
  readonly onWireEvent = this._onWireEvent.event;
  readonly onDidChange = this._onDidChange.event;

  constructor(
    private readonly getWorkspaceCwd: () => string,
    private readonly openSessionsStore?: OpenSessionsStore,
  ) {
    const continueEnabled = vscode.workspace
      .getConfiguration("ompChatExtend")
      .get<boolean>("continueLastSession", true);
    const saved = continueEnabled ? this.openSessionsStore?.get() : undefined;
    const sessionIds = saved?.sessionIds ?? [];

    if (sessionIds.length > 0) {
      const titles = saved?.titles ?? [];
      for (let i = 0; i < sessionIds.length; i += 1) {
        this.createTab(
          false,
          sessionIds[i].trim() || undefined,
          titles[i],
          saved?.cwds?.[i],
          saved?.pendingFiles?.[i] ?? undefined,
        );
      }
      const activeIndex = Math.min(Math.max(saved?.activeIndex ?? 0, 0), this.order.length - 1);
      this.activeId = this.order[activeIndex] ?? this.order[0] ?? "";
      this.persistOpenSessions();
      this.notify();
      return;
    }

    this.createTab(true);
  }

  private notify(): void {
    this._onDidChange.fire({ tabId: this.activeId, change: { type: "reset" } });
  }

  private persistOpenSessions(): void {
    if (!this.openSessionsStore) {
      return;
    }

    const entries = this.order.map((tabId) => ({
      tabId,
      sessionId: this.tabSessionIds.get(tabId)?.trim() || "",
      title: this.tabs.get(tabId)?.title,
    }));

    if (entries.length === 0) {
      this.openSessionsStore.set({ sessionIds: [], titles: [], activeIndex: 0 });
      return;
    }

    let activeIndex = entries.findIndex((entry) => entry.tabId === this.activeId);
    if (activeIndex < 0) {
      activeIndex = entries.length - 1;
    }

    this.openSessionsStore.set({
      sessionIds: entries.map((entry) => entry.sessionId),
      cwds: entries.map((entry) => this.tabs.get(entry.tabId)!.session.getWorkspaceCwdPath()),
      pendingFiles: entries.map(
        ({ tabId }) => this.tabs.get(tabId)?.session.getPendingSessionFile() ?? null,
      ),
      titles: entries.map((entry) => entry.title ?? "New chat"),
      activeIndex,
    });
  }

  private makeSessionStore(tabId: string): SessionIdStore {
    return {
      get: () => this.tabSessionIds.get(tabId),
      set: (sessionId) => {
        const next = sessionId?.trim();
        const previous = this.tabSessionIds.get(tabId);
        if (previous && previous !== next) {
          this.manualTitles.delete(tabId);
          this.tabTitles.delete(tabId);
          const tab = this.tabs.get(tabId);
          if (tab) {
            tab.title = "New chat";
            this._onDidChange.fire({ tabId, change: { type: "tabs" } });
          }
        }
        if (next) {
          this.tabSessionIds.set(tabId, next);
        } else {
          this.tabSessionIds.delete(tabId);
        }
        this.persistOpenSessions();
      },
    };
  }

  private syncTitle(tab: TabRecord): void {
    const manual = this.manualTitles.has(tab.id) ? this.tabTitles.get(tab.id) : undefined;
    const agentTitle = tab.session.getSessionTitle();
    const saved = this.tabTitles.get(tab.id);
    const fromMessages =
      !manual && !agentTitle && !saved ? titleFromMessages(tab.session.getMessages()) : undefined;
    // Manual rename wins; else agent/omp title, then restored/history, then first prompt.
    const next = manual || agentTitle || saved || fromMessages || "New chat";
    if (tab.title !== next) {
      tab.title = next;
    }
    if (manual) {
      return;
    }
    if (agentTitle && saved !== agentTitle) {
      this.tabTitles.set(tab.id, agentTitle);
      this.persistOpenSessions();
    } else if (!saved && fromMessages) {
      this.tabTitles.set(tab.id, fromMessages);
      this.persistOpenSessions();
    }
  }

  getActiveId(): string {
    return this.activeId;
  }

  findTabIdBySessionId(sessionId: string): string | undefined {
    const target = sessionId.trim();
    if (!target) {
      return undefined;
    }
    for (const [tabId, sid] of this.tabSessionIds) {
      if (sid === target) {
        return tabId;
      }
    }
    return undefined;
  }

  getTabs(): ChatTabInfo[] {
    return this.order
      .map((id) => this.tabs.get(id))
      .filter((tab): tab is TabRecord => Boolean(tab))
      .map((tab) => {
        const status = tab.session.getStatus();
        return {
          id: tab.id,
          title: tab.title,
          busy: status.state === "busy",
          status: status.state,
        };
      });
  }

  getSession(id: string): SessionManager | undefined {
    return this.tabs.get(id)?.session;
  }

  active(): SessionManager {
    const tab = this.tabs.get(this.activeId);
    if (!tab) {
      throw new Error("No active chat tab");
    }
    return tab.session;
  }

  createTab(
    activate = true,
    resumeSessionId?: string,
    title?: string,
    cwd = this.getWorkspaceCwd(),
    pendingFile?: string,
  ): string {
    const id = randomUUID();
    if (resumeSessionId?.trim()) {
      this.tabSessionIds.set(id, resumeSessionId.trim());
    }
    const initialTitle = title?.trim() || "New chat";
    if (initialTitle !== "New chat") {
      this.tabTitles.set(id, initialTitle);
    }
    const session = new SessionManager(() => cwd, this.makeSessionStore(id), pendingFile);
    const wireSubscription = session.onWireEvent((event) =>
      this._onWireEvent.fire({ tabId: id, session, event }),
    );
    let lastStatus = session.getStatus().state;
    const subscription = session.onDidChange((change) => {
      const tab = this.tabs.get(id);
      if (!tab) return;
      let stripChanged = false;
      if (
        change.type === "tabs" ||
        change.type === "reset" ||
        (change.type === "messageEnd" && change.message.role === "user")
      ) {
        const title = tab.title;
        this.syncTitle(tab);
        stripChanged = title !== tab.title;
      }
      if (change.type === "status") {
        const status = session.getStatus().state;
        stripChanged = status !== lastStatus;
        lastStatus = status;
      }
      if (change.type !== "tabs") this._onDidChange.fire({ tabId: id, change });
      if (stripChanged) this._onDidChange.fire({ tabId: id, change: { type: "tabs" } });
    });
    this.tabs.set(id, { id, title: initialTitle, session, subscription, wireSubscription });
    this.order.push(id);
    if (activate || !this.activeId) {
      this.activeId = id;
    }
    this.persistOpenSessions();
    this.notify();
    return id;
  }

  async switchTab(id: string): Promise<void> {
    if (!this.tabs.has(id) || this.activeId === id) {
      return;
    }
    this.activeId = id;
    this.persistOpenSessions();
    this.notify();
    void this.active()
      .ensureStarted()
      .catch(() => {
        // surfaced via status
      });
  }

  async closeTab(id: string): Promise<void> {
    const tab = this.tabs.get(id);
    if (!tab) {
      return;
    }

    await tab.session.dispose();
    tab.subscription.dispose();
    tab.wireSubscription.dispose();
    this.tabs.delete(id);
    this.tabSessionIds.delete(id);
    this.tabTitles.delete(id);
    this.manualTitles.delete(id);
    this.order = this.order.filter((item) => item !== id);

    if (this.order.length === 0) {
      this.activeId = "";
      this.createTab(true);
      return;
    }

    if (this.activeId === id) {
      this.activeId = this.order[this.order.length - 1] || this.order[0];
      void this.active()
        .ensureStarted()
        .catch(() => undefined);
    }
    this.persistOpenSessions();
    this.notify();
  }

  async newChat(cwd = this.getWorkspaceCwd()): Promise<void> {
    const id = this.createTab(true, undefined, undefined, cwd);
    await this.getSession(id)!.ensureStarted();
  }

  /** Only called after explicit confirmation. OMP copies the selected journal under a fresh UUID. */
  async forkHistorySession(
    sessionId: string,
    title?: string,
    cwd = this.getWorkspaceCwd(),
  ): Promise<void> {
    const id = this.createTab(true, undefined, title, cwd);
    await this.getSession(id)!.start(undefined, sessionId);
  }

  async restart(overrides?: Partial<OmpClientOptions>): Promise<void> {
    await this.active().restart(overrides);
  }

  async ensureStarted(): Promise<void> {
    await this.active().ensureStarted();
  }

  async abort(): Promise<void> {
    await this.active().abort();
  }

  addAttachment(attachment: Omit<Attachment, "id"> & { id?: string }): Attachment {
    return this.active().addAttachment(attachment);
  }

  removeAttachment(id: string): void {
    this.active().removeAttachment(id);
  }

  getTabTitle(id: string): string | undefined {
    const tab = this.tabs.get(id);
    if (!tab) {
      return undefined;
    }
    return tab.title;
  }

  /** Manually set a tab title (and persist it across reloads). */
  renameTab(id: string, title: string): boolean {
    const tab = this.tabs.get(id);
    if (!tab) {
      return false;
    }
    const next = cleanChatTitle(title) || "New chat";
    tab.title = next;
    this.tabTitles.set(id, next);
    this.manualTitles.add(id);
    this.persistOpenSessions();
    this._onDidChange.fire({ tabId: id, change: { type: "tabs" } });
    return true;
  }

  getSessionIdForTab(id: string): string | undefined {
    const fromMap = this.tabSessionIds.get(id)?.trim();
    if (fromMap) {
      return fromMap;
    }
    return this.tabs.get(id)?.session.getSessionId();
  }

  getAttachments(): Attachment[] {
    return this.active().getAttachments();
  }

  async setThinkingLevel(level: string): Promise<void> {
    await this.active().setThinkingLevel(level);
  }

  isAdvisorEnabled(): boolean | undefined {
    return this.active().isAdvisorEnabled();
  }

  async toggleAdvisor(target?: "on" | "off" | "toggle"): Promise<void> {
    await this.active().toggleAdvisor(target);
  }

  async dispose(): Promise<void> {
    this.persistOpenSessions();
    const all = [...this.tabs.values()];
    for (const tab of all) {
      await tab.session.dispose();
      tab.subscription.dispose();
      tab.wireSubscription.dispose();
    }
    this.tabs.clear();
    this.tabSessionIds.clear();
    this.tabTitles.clear();
    this.manualTitles.clear();
    this.order = [];
    this.activeId = "";
    this._onDidChange.dispose();
    this._onWireEvent.dispose();
  }
}
