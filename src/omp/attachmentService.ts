import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import * as vscode from "vscode";
import type { Attachment, AttachmentKind } from "./types";
import {
  type CapturedTerminalCommand,
  terminalCapture,
} from "./terminalCapture";
type AttachmentHost = {
  addAttachment(attachment: Omit<Attachment, "id"> & { id?: string }): Attachment;
};

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);
// A 6 KiB raster fits in an 8 KiB chip. Larger originals stay on disk for OMP.
const THUMBNAIL_BYTES = 6080;
const TEXT_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".txt", ".css", ".scss",
  ".html", ".htm", ".yml", ".yaml", ".toml", ".py", ".rs", ".go", ".java", ".kt", ".swift",
  ".c", ".h", ".cpp", ".hpp", ".cs", ".sh", ".zsh", ".bash", ".sql", ".graphql", ".env",
  ".xml", ".svg", ".vue", ".svelte", ".rb", ".php", ".lua", ".r", ".dart",
]);

function displayPath(fsPath: string): string {
  return vscode.workspace.asRelativePath(fsPath, false);
}

function kindForPath(fsPath: string, isDirectory: boolean): AttachmentKind {
  if (isDirectory) {
    return "folder";
  }
  const ext = path.extname(fsPath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) {
    return "image";
  }
  return "file";
}

function mimeFromExt(fsPath: string): string | undefined {
  switch (path.extname(fsPath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".svg":
      return "image/svg+xml";
    default:
      return undefined;
  }
}

async function maybePreviewDataUrl(fsPath: string, kind: AttachmentKind, size: number): Promise<string | undefined> {
  if (kind !== "image" || size > THUMBNAIL_BYTES || path.extname(fsPath).toLowerCase() === ".svg") return;
  try {
    const buf = await fs.readFile(fsPath);
    const mime = mimeFromExt(fsPath) ?? "image/png";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

export class AttachmentService {
  constructor(
    private readonly sessions: AttachmentHost,
    private readonly storageUri: vscode.Uri,
  ) {}

  async attachFiles(): Promise<number> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      openLabel: "Attach",
      title: "Attach files to OMP chat",
    });
    if (!uris?.length) {
      return 0;
    }
    let count = 0;
    for (const uri of uris) {
      await this.attachFsPath(uri.fsPath);
      count += 1;
    }
    return count;
  }

  async attachFolder(): Promise<number> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Attach Folder",
      title: "Attach folder to OMP chat",
    });
    if (!uris?.length) {
      return 0;
    }
    await this.attachFsPath(uris[0].fsPath);
    return 1;
  }

  async attachPaths(paths: string[]): Promise<number> {
    let count = 0;
    for (const p of paths) {
      if (!p) continue;
      try {
        await this.attachFsPath(p);
        count += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showWarningMessage(`Could not attach ${p}: ${message}`);
      }
    }
    return count;
  }

  async attachFsPath(fsPath: string): Promise<Attachment> {
    const stat = await fs.stat(fsPath);
    const kind = kindForPath(fsPath, stat.isDirectory());
    const label = displayPath(fsPath);
    const previewDataUrl = await maybePreviewDataUrl(fsPath, kind, stat.size);
    const attachment: Omit<Attachment, "id"> = {
      kind,
      label: kind === "folder" ? `${label}/` : label,
      fsPath,
      path: label,
      mimeType: kind === "image" ? mimeFromExt(fsPath) : undefined,
      previewDataUrl,
      size: stat.isDirectory() ? undefined : stat.size,
    };
    return this.sessions.addAttachment(attachment);
  }

  async attachImageBase64(input: {
    name: string;
    mimeType: string;
    base64: string;
  }): Promise<Attachment> {
    if (!["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"].includes(input.mimeType)) {
      throw new Error("Choose a PNG, JPEG, WebP, GIF or BMP image.");
    }
    if (typeof input.base64 !== "string" || input.base64.length > 16 * 1024 * 1024) {
      throw new Error("Image is larger than 12MB");
    }
    const raw = Buffer.from(input.base64, "base64");
    if (raw.byteLength === 0) {
      throw new Error("Empty image data");
    }
    if (raw.byteLength > 12 * 1024 * 1024) {
      throw new Error("Image is larger than 12MB");
    }

    const dir = path.join(this.storageUri.fsPath, "pasted-images");
    await fs.mkdir(dir, { recursive: true });

    const ext = input.mimeType === "image/jpeg" ? "jpg" : input.mimeType.slice(6);
    const finalPath = path.join(dir, `${randomUUID()}.${ext}`);
    await fs.writeFile(finalPath, raw, { mode: 0o600 });

    const previewDataUrl = raw.byteLength <= THUMBNAIL_BYTES ? `data:${input.mimeType};base64,${input.base64}` : undefined;
    const label = `paste/${path.basename(finalPath)}`;
    const attachment: Omit<Attachment, "id"> = {
      kind: "image",
      label,
      fsPath: finalPath,
      path: label,
      mimeType: input.mimeType || "image/png",
      previewDataUrl,
      size: raw.byteLength,
    };
    return this.sessions.addAttachment(attachment);
  }

  async attachTextFile(input: {
    name: string;
    content: string;
    language?: string;
  }): Promise<Attachment> {
    if (input.content.length > 400_000) {
      throw new Error(`File ${input.name} is too large to paste inline`);
    }
    return this.sessions.addAttachment({
      kind: "text",
      label: input.name,
      path: input.name,
      language: input.language,
      content: input.content,
      size: Buffer.byteLength(input.content, "utf8"),
    });
  }

  async attachTerminalOutput(): Promise<boolean> {
    const recent = terminalCapture.getRecent(20);
    if (recent.length === 0) {
      vscode.window.showInformationMessage(
        "No terminal commands captured yet. Run a command in the VS Code terminal (shell integration required), then try again.",
      );
      return false;
    }

    const active = terminalCapture.getLastForActiveTerminal();
    const items = recent.map((entry, index) => {
      const exit =
        entry.exitCode == null ? "" : entry.exitCode === 0 ? "exit 0" : `exit ${entry.exitCode}`;
      const preview = (entry.output || "").replace(/\s+/g, " ").trim().slice(0, 80);
      return {
        label: entry.command,
        description: [entry.terminalName, exit].filter(Boolean).join(" · "),
        detail: preview || "(no output)",
        entry,
        picked: index === 0 && active?.id === entry.id,
      };
    });

    const pick = await vscode.window.showQuickPick(items, {
      title: "Attach terminal command output",
      placeHolder: "Choose a recent terminal command",
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!pick) {
      return false;
    }
    this.attachTerminalEntry(pick.entry);
    return true;
  }

  attachTerminalEntry(entry: CapturedTerminalCommand): Attachment {
    const label = `terminal: ${entry.command}`.slice(0, 120);
    const content = terminalCapture.formatEntry(entry);
    return this.sessions.addAttachment({
      kind: "text",
      label,
      path: label,
      language: "shellsession",
      content,
      size: Buffer.byteLength(content, "utf8"),
    });
  }

  async attachEditor(kind: "current" | "selection", editor = vscode.window.activeTextEditor): Promise<boolean> {
    if (!editor || (kind === "selection" && editor.selection.isEmpty)) {
      void vscode.window.showInformationMessage(kind === "selection" ? "Select some code first." : "Open a file first.");
      return false;
    }
    const { document, selection } = editor;
    if (kind === "current" && document.uri.scheme === "file") {
      await this.attachFsPath(document.uri.fsPath);
    } else {
      const rel = vscode.workspace.asRelativePath(document.uri);
      this.sessions.addAttachment({ kind: kind === "selection" ? "selection" : "text", language: document.languageId,
        label: kind === "selection" ? `${rel} (selection)` : rel, path: rel, content: document.getText(kind === "selection" ? selection : undefined) });
    }
    return true;
  }

  async showAttachMenu(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const pick = await vscode.window.showQuickPick(
      [
        { label: "$(file) Attach files…", id: "files" },
        { label: "$(folder) Attach folder…", id: "folder" },
        { label: "$(file-code) Attach current file", id: "current" },
        { label: "$(selection) Attach selection", id: "selection" },
        { label: "$(terminal) Attach terminal output", id: "terminal" },
      ],
      { title: "Attach to OMP chat", placeHolder: "Choose what to attach" },
    );
    if (!pick) {
      return;
    }
    if (pick.id === "files") {
      await this.attachFiles();
      return;
    }
    if (pick.id === "folder") {
      await this.attachFolder();
      return;
    }
    if (pick.id === "current" || pick.id === "selection") {
      await this.attachEditor(pick.id, editor);
      return;
    }
    if (pick.id === "terminal") {
      await this.attachTerminalOutput();
    }
  }
}

export function isProbablyTextFile(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  if (!ext) {
    return true;
  }
  return TEXT_EXTS.has(ext);
}

export function uploadsDir(): string {
  return path.join(os.tmpdir(), "omp-vscode-uploads");
}
