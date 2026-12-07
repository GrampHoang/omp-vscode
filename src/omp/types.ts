import type { UiQuestion } from "./extensionUi";
import type { VoicePeerMessage, VoiceViewMessage } from "./voice";

export type ChatRole = "user" | "assistant" | "system";

export type ToolStatus = "running" | "done" | "error";

export interface ToolFileRef {
  path: string;
  /** 1-based start line, when known (read offset / edit range). */
  line?: number;
  /** 1-based end line (inclusive), when known. */
  endLine?: number;
}

export interface ToolCallPart {
  kind: "tool";
  id: string;
  name: string;
  status: ToolStatus;
  inputPreview?: string;
  outputPreview?: string;
  /** Paths touched by edit/write/delete-style tools (best-effort). */
  filePaths?: string[];
  /** Path + optional line range for editor navigation. */
  fileRefs?: ToolFileRef[];
}

export interface TextPart {
  kind: "text";
  text: string;
  textTruncated?: boolean;
}

export interface ThinkingPart {
  kind: "thinking";
  text: string;
  textTruncated?: boolean;
  streaming?: boolean;
  startedAt?: number;
  endedAt?: number;
  /** Best-effort thinking duration in ms (wall clock / omp ttft/duration). */
  durationMs?: number;
}

export type MessagePart = TextPart | ThinkingPart | ToolCallPart;

export interface ChatMessage {
  id: string;
  role: ChatRole;
  parts: MessagePart[];
  createdAt: number;
  partOffset?: number;
  partCount?: number;
  streaming?: boolean;
  /** Waiting to send until the current turn finishes. */
  queued?: boolean;
  /** Attachments shown in the transcript (e.g. image previews). */
  attachments?: Attachment[];
}

export type AttachmentKind = "file" | "folder" | "image" | "selection" | "text" | "context";

export interface Attachment {
  id: string;
  kind: AttachmentKind;
  label: string;
  /** Absolute filesystem path used for omp @mentions */
  fsPath?: string;
  /** Display / workspace-relative path */
  path?: string;
  language?: string;
  /** Inline text for selections or pathless drops */
  content?: string;
  mimeType?: string;
  /** Optional data URL for image thumbnails in the webview */
  previewDataUrl?: string;
  size?: number;
}

export interface SessionStatus {
  state: "starting" | "ready" | "busy" | "error" | "stopped";
  detail?: string;
}

/** Session context window usage from omp get_state.contextUsage */
export interface ContextUsage {
  tokens: number;
  contextWindow: number;
  /** Percentage of the context window used (0-100). */
  percent: number;
}

export interface ChatTabInfo {
  id: string;
  title: string;
  busy: boolean;
  status: SessionStatus["state"];
}

export interface SessionModelInfo {
  id: string;
  name: string;
  provider?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinking?: unknown;
}

/** Workspace file / folder result for @-mention autocomplete */
export interface FileSuggestItem {
  path: string;
  fsPath: string;
  kind: "file" | "folder";
  /** Optional short label override (e.g. "Current file") */
  label?: string;
  detail?: string;
}

export interface AvailableCommand {
  name: string;
  source: string;
  aliases?: string[];
  description?: string;
  input?: { hint?: string };
  subcommands?: { name: string; description?: string; usage?: string }[];
}

export interface QueueState {
  steering: string[];
  followUp: string[];
  liveSteered: number;
}

export interface SessionScope { tabId: string; generation: number }
export type TranscriptChange =
  | { type: "messageStart" | "messageEnd"; message: ChatMessage }
  | { type: "partDelta"; id: string; index: number; kind: "text" | "thinking"; delta: string }
  | { type: "toolUpdate"; id: string; index: number; tool: ToolCallPart };
export type SessionChange = TranscriptChange
  | { type: "status" | "config" | "tabs" | "attachments" | "queue" | "commands" | "reset" };

export type HostToWebview = VoiceViewMessage | (Partial<SessionScope> & (
  | TranscriptChange
  | { type: "messagePage"; message: ChatMessage }
  | { type: "toolImage"; src: string; alt: string }
  | { type: "notice"; severity: "info" | "warning" | "error"; text: string }
  | { type: "extensionStatus"; items: string[]; below?: string[] }
  | { type: "commands"; commands: AvailableCommand[] }
  | { type: "queue"; queue: QueueState }
  | { type: "prediction"; text: string; position: number; requestId: number; suggestion: string }
  | {
      type: "ready";
      status: SessionStatus;
      messages: ChatMessage[];
      historyTruncated?: boolean;
      commands: AvailableCommand[];
      queue: QueueState;
      extensionStatus: string[];
      extensionStatusBelow?: string[];
      wordPrediction: boolean;
      attachments: Attachment[];
      showThinking: boolean;
      showTerminal?: boolean;
      showTools?: boolean;
      model?: string;
      thinkingLevel?: string;
      reasoningSupported?: boolean;
      advisorEnabled?: boolean;
      approvalMode?: string;
      displayName?: string;
      contextUsage?: ContextUsage | null;
      tabs?: ChatTabInfo[];
      activeTabId?: string;
      uiQuestion?: UiQuestion | null;
    }
  | { type: "status"; status: SessionStatus }
  | { type: "messages"; messages: ChatMessage[] }
  | { type: "attachments"; attachments: Attachment[] }
  | { type: "error"; message: string }
  | {
      type: "config";
      wordPrediction?: boolean;
      showThinking?: boolean;
      showTerminal?: boolean;
      showTools?: boolean;
      model?: string;
      thinkingLevel?: string;
      reasoningSupported?: boolean;
      advisorEnabled?: boolean;
      approvalMode?: string;
      displayName?: string;
      contextUsage?: ContextUsage | null;
      tabs?: ChatTabInfo[];
      activeTabId?: string;
      uiQuestion?: UiQuestion | null;
    }
  | { type: "contextUsage"; contextUsage: ContextUsage | null; model?: string }
  | { type: "tabs"; tabs: ChatTabInfo[]; activeTabId: string }
  | { type: "fileResults"; requestId: number; files: FileSuggestItem[] }
  | { type: "uiQuestion"; question: UiQuestion | null }
  | { type: "composerPrefill"; text: string; append?: boolean }
  | { type: "inlineImage"; clientId?: string; attachment: Attachment }
  | { type: "toggleCollapseAll"; expand?: boolean }
));

export type WebviewToHost = VoicePeerMessage | { type: "ready" } | (SessionScope & (
  | { type: "send"; text: string; streamingBehavior?: "steer" | "followUp" }
  | { type: "predictWord"; text: string; position: number; requestId: number }
  | { type: "predictionFeedback"; text: string; position: number; suggestion: string; accepted: boolean }
  | { type: "openToolResult"; id: string; toolId: string }
  | { type: "openMessage"; id: string }
  | { type: "messagePage"; id: string; endIndex: number }
  | { type: "stop" }
  | { type: "newChat" }
  | { type: "switchTab"; id: string }
  | { type: "closeTab"; id: string }
  | { type: "tabContextMenu"; id: string }
  | { type: "restart" }
  | { type: "history" }
  | { type: "browseTranscript" }
  | { type: "moreMenu" }
  | { type: "pickModel" }
  | { type: "pickThinkingLevel" }
  | { type: "setThinkingLevel"; level: string }
  | { type: "toggleAdvisor" }
  | { type: "setApprovalMode"; mode: string }
  | { type: "showUsage" }
  | { type: "showTogglesMenu" }
  | { type: "toggleThinkingVisibility" }
  | { type: "toggleTerminalVisibility" }
  | { type: "toggleToolsVisibility" }
  | { type: "attachMenu" }
  | { type: "attachFiles" }
  | { type: "attachFolder" }
  | { type: "attachTerminal" }
  | { type: "attachPaths"; paths: string[] }
  | {
      type: "attachImage";
      name: string;
      mimeType: string;
      base64: string;
      clientId?: string;
    }
  | {
      type: "attachTextFile";
      name: string;
      content: string;
      language?: string;
    }
  | { type: "removeAttachment"; id: string }
  | { type: "recallQueued" | "removeQueued" | "promoteQueued"; queue: "steering" | "followUp"; index: number; text: string }
  | { type: "copy"; text: string }
  | { type: "insert"; text: string }
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  | { type: "openExternal"; url: string }
  | { type: "searchFiles"; query: string; requestId: number }
  | { type: "runSlashCommand"; command: string; source: string; args?: string; streamingBehavior?: "steer" | "followUp" }
  | {
      type: "answerUiQuestion";
      id: string;
      confirmed?: boolean;
      value?: string;
      cancelled?: boolean;
      answers?: unknown[];
      data?: Record<string, unknown>;
    }
));

export interface OmpRpcEvent {
  type: string;
  [key: string]: unknown;
}

export interface AssistantMessageEvent {
  type: string;
  delta?: string;
  contentIndex?: number;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface OmpClientOptions {
  ompPath: string;
  cwd: string;
  workspaceTrusted: boolean;
  freshSessionId?: string;
  forkSessionId?: string;
  profile?: string;
  model?: string;
  thinking?: string;
  approvalMode?: string;
  autoApprove?: boolean;
  continueLastSession?: boolean;
  /** Resume an exact saved OMP session. Never fall back to the latest session. */
  resumeSessionId?: string;
  extraArgs?: string[];
}
