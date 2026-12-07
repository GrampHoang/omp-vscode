(function () {
  const host = acquireVsCodeApi();
  const scope = () => ({tabId: state.activeTabId, generation: state.generation});
  const isCurrent = origin => origin.tabId === state.activeTabId && origin.generation === state.generation;
  const vscode = {...host, postMessage(message, origin = scope()) {
    if (message.type === "ready") return host.postMessage(message);
    if (origin.tabId) host.postMessage({...message, ...origin});
  }};
  const voice = globalThis.ompVoice?.mount({post: m => host.postMessage(m), container: document.getElementById("voice-status")});
  window.addEventListener("pagehide", () => voice?.dispose());
  const savedWebviewState = (typeof vscode.getState === "function" ? vscode.getState() : null) || {};
  const collapseOpenIds = new Set(Array.isArray(savedWebviewState.collapseOpenIds) ? savedWebviewState.collapseOpenIds : []);

  function persistCollapseState() {
    while (collapseOpenIds.size > 512) collapseOpenIds.delete(collapseOpenIds.values().next().value);
    if (typeof vscode.setState === "function") {
      const cur = (typeof vscode.getState === "function" ? vscode.getState() : null) || {};
      vscode.setState(Object.assign({}, cur, { collapseOpenIds: Array.from(collapseOpenIds) }));
    }
  }
  /** Webview wall-clock for thinking blocks: id -> { startedAt, endedAt }. */
  const thinkingClock = new Map();
  let thinkingTimer = null;

  const messagesEl = document.getElementById("messages");
  const emptyEl = document.getElementById("empty");
  const statusDot = document.getElementById("statusDot");
  const inputEl = document.getElementById("input");
  const sendBtn = document.getElementById("sendBtn");
  const stopBtn = document.getElementById("stopBtn");
  const newChatBtn = document.getElementById("newChatBtn");
  const historyBtn = document.getElementById("historyBtn");
  const moreBtn = document.getElementById("moreBtn");
  const attachBtn = document.getElementById("attachBtn");
  const togglesBtn = document.getElementById("togglesBtn");
  const attachFilesBtn = document.getElementById("attachFilesBtn");
  const attachFolderBtn = document.getElementById("attachFolderBtn");
  const attachmentsEl = document.getElementById("attachments");
  const dropOverlay = document.getElementById("dropOverlay");
  const modelBtn = document.getElementById("modelBtn");
  const thinkingBtn = document.getElementById("thinkingBtn");
  const approvalBtn = document.getElementById("approvalBtn");
  const modelLabel = document.getElementById("modelLabel");
  const thinkingLabelEl = document.getElementById("thinkingLabel");
  const approvalLabelEl = document.getElementById("approvalLabel");
  const greetingTitle = document.getElementById("greetingTitle");
  const usageBtn = document.getElementById("usageBtn");
  const usageLabel = document.getElementById("usageLabel");
  const usageProgress = document.getElementById("usageProgress");
  const tabsEl = document.getElementById("tabs");
  const suggestEl = document.getElementById("suggest");
  const suggestHeaderEl = document.getElementById("suggestHeader");
  const approvalPopover = document.getElementById("approvalPopover");
  const togglesPopover = document.getElementById("togglesPopover");
  const suggestListEl = document.getElementById("suggestList");
  const uiQuestionEl = document.getElementById("uiQuestion");
  const activeQuestionEl = document.getElementById("activeQuestion");
  const imagePreviewEl = document.getElementById("imagePreview");
  const imagePreviewImg = document.getElementById("imagePreviewImg");
  const queuePanelEl = document.getElementById("queuePanel");
  const queueToggleEl = document.getElementById("queueToggle");
  const queueToggleLabelEl = document.getElementById("queueToggleLabel");
  const queueMenuEl = document.getElementById("queueMenu");
  const queueListEl = document.getElementById("queueList");
  const activeStatusBarEl = document.getElementById("activeStatusBar");
  const activeStatusTimeEl = document.getElementById("activeStatusTime");
  const activeStatusLabelEl = document.getElementById("activeStatusLabel");
  let activeTurnStartMs = 0;


  let state = {
    status: { state: "starting", detail: "Starting…" },
    messages: [],
    attachments: [],
    showThinking: true,
    showTools: true,
    showTerminal: true,
    model: "Model",
    thinkingLevel: "auto",
    reasoningSupported: true,
    advisorEnabled: false,
    approvalMode: undefined,
    generation: undefined,
    commands: [],
    queue: {steering: [], followUp: [], liveSteered: 0},
    wordPrediction: false,
    mode: "Agent",
    displayName: "",
    contextUsage: null,
    tabs: [],
    activeTabId: "",
    uiQuestion: null,
  };

  let dragDepth = 0;
  // Follow new output only while the user is already near the bottom.
  let stickToBottom = true;
  let queueMenuOpen = false;

  function isNearBottom(el, threshold) {
    if (!el) return true;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    return gap <= (threshold == null ? 80 : threshold);
  }

  function scrollMessagesToBottom(force) {
    if (!messagesEl) return;
    if (!force && !stickToBottom) return;
    messagesEl.scrollTop = messagesEl.scrollHeight;
    stickToBottom = true;
  }

  const drafts = new Map();
  const generations = new Map();
  const dirty = new Set();
  const dirtyParts = new Map();
  let historyButton;
  const liveMessages = new Map();
  const mounted = new Map();
  const pages = new Map();
  const requestedPages = new Map();
  let frameId = 0;
  let chromeDirty = true;
  let windowDirty = true;
  let selectedCommand = null;
  let prediction = null;
  let predictionTimer;
  let predictionRequest = 0;
  let predictionHint;
  let extensionStatusEl, extensionStatusBelowEl;
  let noticeEl;
  const approvalNames = {"always-ask":"Ask", "always-ask-cached":"Ask (cached)", write:"Write", yolo:"YOLO"};
  function saveDraft(tabId, generation, text, command) {
    drafts.set(tabId, {generation, text, command});
  }
  function clearPrediction() {
    clearTimeout(predictionTimer);
    ++predictionRequest;
    prediction = null;
    if (predictionHint) predictionHint.hidden = true;
  }
  function schedulePrediction() {
    clearPrediction();
    if (!state.wordPrediction || document.hidden || document.activeElement !== inputEl || suggest.open) return;
    const origin = scope();
    const requestId = predictionRequest;
    predictionTimer = setTimeout(() => {
      if (!isCurrent(origin) || document.activeElement !== inputEl || !window.getSelection()?.isCollapsed) return;
      const text = getComposerText();
      if (text.trim()) vscode.postMessage({type:"predictWord", text, position:getComposerCaretOffset(), requestId}, origin);
    }, 350);
  }
  function predictionMatches(p) {
    return isCurrent(p) && document.activeElement === inputEl && p.requestId === predictionRequest &&
      p.text === getComposerText() && window.getSelection()?.isCollapsed && p.position === getComposerCaretOffset();
  }
  function answerPrediction(accepted) {
    const p = prediction;
    if (!p || !predictionMatches(p)) { clearPrediction(); return false; }
    clearPrediction();
    vscode.postMessage({type:"predictionFeedback", text:p.text, position:p.position, suggestion:p.suggestion, accepted});
    if (accepted) {
      insertComposerNodesAtCaret([document.createTextNode(p.suggestion)]);
      autosize();
    }
    return true;
  }
  let suggest = {
    open: false,
    kind: null, // "file" | "command"
    items: [],
    active: 0,
    start: 0,
    end: 0,
    query: "",
    requestId: 0,
  };
  let searchTimer = null;

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isSafeHref(href) {
    if (!href) return false;
    const value = String(href).trim();
    if (!value) return false;
    if (/^\s*javascript:/i.test(value)) return false;
    if (/^\s*data:/i.test(value)) return false;
    return /^(https?:\/\/|vscode:|file:|mailto:|#|\/|\.\/|\.\.\/|[A-Za-z]:\\)/i.test(value) || !/^[a-z][a-z0-9+.-]*:/i.test(value);
  }

  function looksLikeFileMention(pathValue) {
    const value = String(pathValue || "").trim();
    if (!value) return false;
    // Keep emails / twitter-style handles as plain text.
    if (value.indexOf("/") >= 0 || value.indexOf("\\") >= 0) return true;
    if (/\/$/.test(value)) return true;
    if (/\.[A-Za-z0-9]{1,12}$/.test(value)) return true;
    return false;
  }

  function renderInlineMarkdown(text) {
    const codes = [];
    const mentions = [];
    let s = String(text == null ? "" : text);
    s = s.replace(/`([^`\n]+)`/g, function (_, code) {
      codes.push(code);
      return "\u0000CODE" + (codes.length - 1) + "\u0000";
    });
    // Pull path-like @mentions out before HTML escaping so they can render as chips.
    s = s.replace(/(^|[\s([{\"'])@([^\s\]})\"']+)/g, function (match, lead, mentionPath) {
      if (!looksLikeFileMention(mentionPath)) return match;
      mentions.push(mentionPath);
      return lead + "\u0000MENTION" + (mentions.length - 1) + "\u0000";
    });
    s = escapeHtml(s);

    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, function (_, label, href, title) {
      if (!isSafeHref(href)) return label;
      const titleAttr = title ? ' title="' + escapeHtml(title) + '"' : "";
      return '<a href="' + escapeHtml(href) + '" data-href="' + escapeHtml(href) + '"' + titleAttr + ">" + label + "</a>";
    });

    s = s.replace(/~~(.+?)~~/g, "<del>$1</del>");
    s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__(.+?)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?!\s)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^\w_])_(?!\s)([^_\n]+?)(?!\s)_(?!_)/g, "$1<em>$2</em>");

    s = s.replace(/\u0000MENTION(\d+)\u0000/g, function (_, idx) {
      const mentionPath = mentions[Number(idx)] || "";
      if (!mentionPath) return "";
      const isFolder = /[\\\/]$/.test(mentionPath);
      const openPath = mentionPath.replace(/[\\\/]+$/, "");
      const label = "@" + mentionPath;
      return (
        '<button type="button" class="file-link mention-chip' + (isFolder ? " folder" : "") + '" data-action="open-file" data-path="' +
          escapeHtml(openPath) +
          '" title="' + escapeHtml(label) + '">' +
          (isFolder ? folderChipIcon() : fileChipIcon()) +
          '<span class="file-link-label">' + escapeHtml(label) + '</span>' +
        "</button>"
      );
    });
    s = s.replace(/\u0000CODE(\d+)\u0000/g, function (_, idx) {
      return "<code>" + escapeHtml(codes[Number(idx)] || "") + "</code>";
    });
    return s;
  }

  function safeEncode(str) {
    try {
      return encodeURIComponent(str);
    } catch (_) {
      try {
        return encodeURIComponent(unescape(encodeURI(str)));
      } catch (_) {
        return "";
      }
    }
  }

  function safeDecode(str) {
    if (!str) return "";
    try {
      return decodeURIComponent(str);
    } catch (_) {
      return str;
    }
  }

  function renderCodeBlock(lang, code) {
    const clean = String(code || "").replace(/\n$/, "");
    if (!clean.trim()) {
      return "";
    }
    const safe = escapeHtml(clean);
    return (
      '<div class="md-code">' +
        '<div class="md-pre" data-code="' + safeEncode(clean) + '"><code data-lang="' + escapeHtml(lang || "") + '">' + safe + "</code></div>" +
        '<div class="code-actions">' +
          '<button class="mini" data-action="copy-code">Copy</button>' +
          '<button class="mini" data-action="insert-code">Insert</button>' +
        "</div>" +
      "</div>"
    );
  }

  function isTableSeparatorLine(line) {
    const t = String(line || "").trim();
    if (!t || t.indexOf("|") < 0) return false;
    const inner = t.replace(/^\|/, "").replace(/\|$/, "");
    const cells = inner.split("|");
    if (!cells.length) return false;
    return cells.every(function (cell) {
      return /^\s*:?-{3,}:?\s*$/.test(cell);
    });
  }

  function looksLikeTableStart(lines, index) {
    if (index + 1 >= lines.length) return false;
    const header = String(lines[index] || "");
    if (!header.trim() || header.indexOf("|") < 0) return false;
    if (isTableSeparatorLine(header)) return false;
    return isTableSeparatorLine(lines[index + 1]);
  }

  function splitTableCells(line) {
    let t = String(line || "").trim();
    if (t.charAt(0) === "|") t = t.slice(1);
    if (t.charAt(t.length - 1) === "|") t = t.slice(0, -1);
    const cells = [];
    let cur = "";
    for (let i = 0; i < t.length; i++) {
      const ch = t.charAt(i);
      if (ch === "\\" && i + 1 < t.length && t.charAt(i + 1) === "|") {
        cur += "|";
        i += 1;
        continue;
      }
      if (ch === "|") {
        cells.push(cur.replace(/^\s+|\s+$/g, ""));
        cur = "";
        continue;
      }
      cur += ch;
    }
    cells.push(cur.replace(/^\s+|\s+$/g, ""));
    return cells;
  }

  function parseTableAlignments(sepLine) {
    return splitTableCells(sepLine).map(function (cell) {
      const bare = cell.replace(/\s+/g, "");
      const left = bare.charAt(0) === ":";
      const right = bare.charAt(bare.length - 1) === ":";
      if (left && right) return "center";
      if (right) return "right";
      if (left) return "left";
      return "";
    });
  }

  function renderMarkdownTable(headerLine, sepLine, bodyLines) {
    const headers = splitTableCells(headerLine);
    const aligns = parseTableAlignments(sepLine);
    let colCount = Math.max(headers.length, aligns.length);
    for (let r = 0; r < bodyLines.length; r++) {
      colCount = Math.max(colCount, splitTableCells(bodyLines[r]).length);
    }
    if (colCount < 1) colCount = 1;

    function alignStyle(i) {
      const a = aligns[i] || "";
      return a ? ' style="text-align:' + a + '"' : "";
    }

    let html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
    for (let i = 0; i < colCount; i++) {
      html += "<th" + alignStyle(i) + ">" + renderInlineMarkdown(headers[i] || "") + "</th>";
    }
    html += "</tr></thead><tbody>";
    for (let r = 0; r < bodyLines.length; r++) {
      const cells = splitTableCells(bodyLines[r]);
      html += "<tr>";
      for (let i = 0; i < colCount; i++) {
        html += "<td" + alignStyle(i) + ">" + renderInlineMarkdown(cells[i] || "") + "</td>";
      }
      html += "</tr>";
    }
    html += "</tbody></table></div>";
    return html;
  }

  const markdownHeading = /^(#{1,6})\s+(.+?)\s*$/;
  function renderMarkdownBlocks(src) {
    const lines = String(src || "").replace(/\r\n/g, "\n").split("\n");
    let html = "";
    let i = 0;

    function flushParagraph(buf) {
      if (!buf.length) return;
      const body = buf.map(function (line) { return renderInlineMarkdown(line); }).join("<br>");
      html += '<p>' + body + "</p>";
      buf.length = 0;
    }

    while (i < lines.length) {
      const line = lines[i];
      if (!String(line).trim()) {
        i += 1;
        continue;
      }

      const heading = markdownHeading.exec(line);
      if (heading) {
        const level = Math.min(heading[1].length, 4);
        html += "<h" + level + ">" + renderInlineMarkdown(heading[2]) + "</h" + level + ">";
        i += 1;
        continue;
      }

      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        html += "<hr />";
        i += 1;
        continue;
      }

      if (looksLikeTableStart(lines, i)) {
        const headerLine = lines[i];
        const sepLine = lines[i + 1];
        i += 2;
        const body = [];
        while (i < lines.length) {
          const cur = lines[i];
          if (!String(cur).trim()) break;
          if (String(cur).indexOf("|") < 0) break;
          if (/^(#{1,6})\s+/.test(cur)) break;
          if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(cur)) break;
          if (/^\s*>\s?/.test(cur)) break;
          body.push(cur);
          i += 1;
        }
        html += renderMarkdownTable(headerLine, sepLine, body);
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        html += "<blockquote>" + renderMarkdownBlocks(quote.join("\n")) + "</blockquote>";
        continue;
      }

      if (/^\s*([-*+])\s+/.test(line)) {
        html += "<ul>";
        while (i < lines.length && /^\s*([-*+])\s+/.test(lines[i])) {
          const item = lines[i].replace(/^\s*([-*+])\s+/, "");
          html += "<li>" + renderInlineMarkdown(item) + "</li>";
          i += 1;
        }
        html += "</ul>";
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        html += "<ol>";
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const item = lines[i].replace(/^\s*\d+\.\s+/, "");
          html += "<li>" + renderInlineMarkdown(item) + "</li>";
          i += 1;
        }
        html += "</ol>";
        continue;
      }

      const para = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (!String(cur).trim()) break;
        if (markdownHeading.test(cur)) break;
        if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(cur)) break;
        if (looksLikeTableStart(lines, i)) break;
        if (/^\s*>\s?/.test(cur)) break;
        if (/^\s*([-*+])\s+/.test(cur)) break;
        if (/^\s*\d+\.\s+/.test(cur)) break;
        para.push(cur);
        i += 1;
      }
      flushParagraph(para);
    }

    return html;
  }

  function renderMarkdownish(text) {
    const raw = String(text == null ? "" : text);
    if (!raw.trim()) return "<p></p>";
    // Safely isolate inline <think> or <thought> tags so thoughts with code blocks never break into the chat
    if (/<(?:think|thought)>/i.test(raw)) {
      let thinkHtml = "";
      let thoughtIndex = 0;
      const cleaned = raw.replace(/<(think|thought)>([\s\S]*?)(?:<\/\1>|$)/gi, function (_, tag, thought) {
        if (state.showThinking === false) return "";
        const body = escapeHtml(thought.trim());
        const snippet = latestThinkingSnippet(thought);
        thinkHtml +=
          `<details class="collapse thinking" data-key="inline-thought:${thoughtIndex++}">` +
            '<summary class="collapse-summary">' +
              '<span class="collapse-row">' +
                '<span class="collapse-title">Thought</span>' +
                (snippet ? '<span class="thinking-preview">· ' + escapeHtml(snippet) + '</span>' : '') +
              '</span>' +
            '</summary>' +
            '<div class="collapse-body"><pre class="thinking-body">' + body + '</pre></div>' +
          '</details>';
        return "";
      });
      if (cleaned !== raw) {
        return thinkHtml + (cleaned.trim() ? renderMarkdownish(cleaned) : "");
      }
    }


    const lines = raw.split(/\r?\n/);
    const blocks = [];
    let inCode = false;
    let fence = "";
    let lang = "";
    let currentLines = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!inCode) {
        const match = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
        if (match) {
          if (currentLines.length) {
            blocks.push({ type: "text", content: currentLines.join("\n") });
            currentLines = [];
          }
          inCode = true;
          fence = match[1];
          lang = match[2].trim();
        } else {
          currentLines.push(line);
        }
      } else {
        const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1][0] === fence[0] && closeMatch[1].length >= fence.length) {
          blocks.push({ type: "code", lang: lang, code: currentLines.join("\n") });
          currentLines = [];
          inCode = false;
          fence = "";
          lang = "";
        } else {
          currentLines.push(line);
        }
      }
    }

    if (currentLines.length) {
      if (inCode) {
        blocks.push({ type: "code", lang: lang, code: currentLines.join("\n") });
      } else {
        blocks.push({ type: "text", content: currentLines.join("\n") });
      }
    }

    let html = "";
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.type === "code") {
        html += renderCodeBlock(b.lang, b.code);
      } else if (b.content && b.content.trim()) {
        html += renderMarkdownBlocks(b.content);
      }
    }
    return html || "<p></p>";
  }

  function hasTextPart(msg) {
    return Boolean(msg && msg.parts && msg.parts.some(function (p) { return p.kind === "text" && p.text; }));
  }


  function thinkingCollapseId(msg, partIndex) {
    return JSON.stringify([state.activeTabId, state.generation, msg.id, "thinking", partIndex]);
  }

  function isThinkingLive(part, msg) {
    return (
      Boolean(msg && msg.streaming) &&
      (part.streaming === true ||
        (part.streaming !== false && !part.endedAt && hasTextPart(msg) === false))
    );
  }
  function cleanThinkingText(text) {
    if (!text) return "";
    return String(text).replace(/^\n+/, "").replace(/\n+$/, "");
  }
  function latestThinkingSnippet(text) {
    if (!text) return "";
    const cleaned = cleanThinkingText(text).trim();
    if (!cleaned) return "";
    const lines = cleaned.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    if (!lines.length) return "";
    const lastLine = lines[lines.length - 1];
    const stripped = lastLine.replace(/^[*#\-–—>\s]+/, "").trim();
    if (!stripped) return "";
    return stripped.length > 55 ? stripped.slice(0, 53) + "…" : stripped;
  }




  if (messagesEl) {
    messagesEl.addEventListener("toggle", function (event) {
      const target = event.target;
      if (!target || !target.classList || !target.classList.contains("collapse")) return;
      const id = target.getAttribute("data-collapse-id");
      if (!id) return;
      if (target.open) {
        collapseOpenIds.add(id);
        collapseOpenIds.delete("closed:" + id);
      } else {
        collapseOpenIds.delete(id);
        collapseOpenIds.add("closed:" + id);
      }
      persistCollapseState();
      if (target.matches("details.tool")) {
        const article = target.closest("article");
        if (article) { dirty.add(article.dataset.id); schedule(); }
      }
    }, true);
  }

  function isCollapseOpen(id, autoOpen) {
    if (collapseOpenIds.has(id)) return true;
    if (collapseOpenIds.has("closed:" + id)) return false;
    return Boolean(autoOpen);
  }

  function toggleAllCollapses(forcedExpand) {
    const collapses = Array.prototype.slice.call(document.querySelectorAll("details.collapse"));
    if (!collapses.length) return;
    const anyClosed = collapses.some(function (el) { return !el.open; });
    const shouldExpand = forcedExpand !== undefined ? Boolean(forcedExpand) : anyClosed;
    collapses.forEach(function (el) {
      el.open = shouldExpand;
      const id = el.getAttribute("data-collapse-id");
      if (id) {
        if (shouldExpand) {
          collapseOpenIds.add(id);
          collapseOpenIds.delete("closed:" + id);
        } else {
          collapseOpenIds.delete(id);
          collapseOpenIds.add("closed:" + id);
        }
      }
    });
    persistCollapseState();
  }

  function collapseOpenAttr(id, autoOpen) {
    return isCollapseOpen(id, autoOpen) ? " open" : "";
  }

  function chevronIcon() {
    return (
      '<svg class="collapse-chevron" viewBox="0 0 16 16" aria-hidden="true">' +
        '<path fill="currentColor" d="M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06z"/>' +
      '</svg>'
    );
  }

  function collapseSpinner() {
    return '<span class="collapse-spinner" aria-hidden="true"></span>';
  }

  function thinkingLeadIcon(isLive) {
    return isLive ? collapseSpinner() : chevronIcon();
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return "<1s";
    const sec = Math.round(ms / 1000);
    if (sec < 60) return sec + "s";
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem ? min + "m " + rem + "s" : min + "m";
  }

  function thinkingDurationMs(part, collapseId) {
    if (part && Number.isFinite(Number(part.durationMs)) && Number(part.durationMs) > 0) {
      return Number(part.durationMs);
    }
    const clock = collapseId ? thinkingClock.get(collapseId) : null;
    const start = Number(part && part.startedAt != null ? part.startedAt : clock && clock.startedAt);
    const end = Number(
      part && part.endedAt != null
        ? part.endedAt
        : clock && clock.endedAt != null
          ? clock.endedAt
          : Date.now(),
    );
    if (Number.isFinite(start) && end >= start) {
      const measured = end - start;
      if (measured >= 1000) return measured;
    }
    if (clock && Number.isFinite(clock.startedAt)) {
      const localEnd = clock.endedAt != null ? clock.endedAt : Date.now();
      const local = localEnd - clock.startedAt;
      if (local >= 1000) return local;
    }
    return Number.isFinite(start) && end >= start ? Math.max(0, end - start) : 0;
  }

  function startThinkingClock(id) {
    if (thinkingClock.size >= 256) thinkingClock.delete(thinkingClock.keys().next().value);
    thinkingClock.set(id, { startedAt: Date.now() });
  }

  function thinkingLabel(part, isLive, collapseId) {
    if (isLive) {
      if (collapseId && !thinkingClock.has(collapseId)) {
        startThinkingClock(collapseId);
      }
      const ms = thinkingDurationMs(part, collapseId);
      const dur = formatDuration(ms);
      return dur && ms >= 1000 ? "Thinking for " + dur : "Thinking…";
    }
    if (collapseId) {
      const clock = thinkingClock.get(collapseId);
      if (clock && clock.endedAt == null) {
        clock.endedAt = Date.now();
      }
    }
    const ms = thinkingDurationMs(part, collapseId);
    const dur = formatDuration(ms);
    if (dur) return "Thought for " + dur;
    return "Thought";
  }

  function syncThinkingTimer() {
    const hasLive = Boolean(document.querySelector(".collapse.thinking.live"));
    if (!hasLive) {
      if (thinkingTimer) {
        clearInterval(thinkingTimer);
        thinkingTimer = null;
      }
      return;
    }
    if (thinkingTimer) return;
    thinkingTimer = setInterval(function () {
      const nodes = document.querySelectorAll(".collapse.thinking.live");
      if (!nodes.length) {
        clearInterval(thinkingTimer);
        thinkingTimer = null;
        return;
      }
      nodes.forEach(function (details) {
        const id = details.getAttribute("data-collapse-id") || "";
        const title = details.querySelector(".collapse-title");
        if (title) {
          if (id && !thinkingClock.has(id)) {
            startThinkingClock(id);
          }
          const clock = thinkingClock.get(id);
          const ms = clock ? Date.now() - clock.startedAt : 0;
          const dur = formatDuration(ms);
          const nextTitle = dur && ms >= 1000 ? "Thinking for " + dur : "Thinking…";
          if (title.textContent !== nextTitle) {
            title.textContent = nextTitle;
          }
        }
      });
    }, 500);
    if (typeof thinkingTimer.unref === "function") thinkingTimer.unref();
  }

  function normalizeToolKey(name) {
    return String(name || "tool").trim().toLowerCase();
  }

  function toolLeafName(name) {
    let key = normalizeToolKey(name);
    // Common wrappers: mcp__server_tool, mcp_pi-agent_mcp__server_tool, server/tool
    if (key.includes("mcp__")) {
      key = key.slice(key.lastIndexOf("mcp__") + 5);
    } else if (key.includes("__")) {
      key = key.split("__").pop();
    } else if (key.includes("/")) {
      key = key.split("/").pop();
    }
    key = key.replace(/^mcp[_-]*/, "");
    return key || "tool";
  }

  function humanizeWords(value) {
    return String(value || "")
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  function parseToolIdentity(name) {
    const leaf = toolLeafName(name);
    const prefixes = [
      ["obscura_browser_", "Browser"],
      ["obscura_", "Browser"],
      ["open_design_", "Design"],
      ["headroom_", "Headroom"],
      ["pi-agent_", ""],
      ["pi_agent_", ""],
    ];
    for (let i = 0; i < prefixes.length; i += 1) {
      const prefix = prefixes[i][0];
      const group = prefixes[i][1];
      if (leaf.indexOf(prefix) === 0) {
        return { leaf: leaf, action: leaf.slice(prefix.length), group: group };
      }
    }
    // open_design-style without trailing underscore already handled; also
    // browser_navigate / web_search style single tokens.
    return { leaf: leaf, action: leaf, group: "" };
  }

  function toolTitle(name, inputPreview) {
    const key = normalizeToolKey(name);
    const identity = parseToolIdentity(name);
    const actionKey = identity.action || identity.leaf || key;

    if (key === "bash" || key === "shell" || actionKey === "bash" || actionKey === "shell") {
      const obj = parseToolInput(inputPreview);
      const cmd = obj && (obj.command || obj.cmd);
      if (typeof cmd === "string") {
        if (/^\s*ls\b/.test(cmd)) return "Listed directory";
        if (/^\s*find\b/.test(cmd)) return "Found files";
        if (/^\s*cat\b/.test(cmd)) return "Read";
        if (/^\s*rg\b|^\s*grep\b/.test(cmd)) return "Grep";
      }
      return "Ran command";
    }

    const map = {
      read: "Read",
      read_file: "Read",
      get_file: "Read",
      grep: "Grep",
      glob: "Searched files",
      write: "Wrote",
      write_file: "Wrote",
      edit: "Edited",
      strreplace: "Edited",
      search_replace: "Edited",
      apply_patch: "Edited",
      hashline: "Edited",
      delete: "Deleted",
      delete_file: "Deleted",
      web_search: "Searched web",
      webfetch: "Fetched",
      fetch: "Fetched",
      todo: "Updated todos",
      todowrite: "Updated todos",
      navigate: "Navigate",
      browser_navigate: "Navigate",
      browser_click: "Click",
      click: "Click",
      browser_fill: "Fill",
      fill: "Fill",
      browser_type: "Type",
      type: "Type",
      browser_snapshot: "Snapshot",
      snapshot: "Snapshot",
      browser_screenshot: "Screenshot",
      screenshot: "Screenshot",
      browser_scroll: "Scroll",
      scroll: "Scroll",
      browser_wait_for: "Wait",
      wait_for: "Wait",
      browser_wait_for_text: "Wait for text",
      wait_for_text: "Wait for text",
      browser_tabs: "Browser tabs",
      browser_tab_new: "New tab",
      browser_tab_close: "Close tab",
      browser_reload: "Reload",
      browser_back: "Back",
      browser_forward: "Forward",
      get_artifact: "Get artifact",
      get_project: "Get project",
      list_files: "List files",
      list_projects: "List projects",
      search_files: "Search files",
      create_artifact: "Create artifact",
      create_project: "Create project",
      start_run: "Start run",
      get_run: "Get run",
      compress: "Compress",
      headroom_compress: "Compress",
      retrieve: "Retrieve",
      headroom_retrieve: "Retrieve",
    };

    if (map[key]) return map[key];
    if (map[identity.leaf]) return map[identity.leaf];
    if (map[actionKey]) return map[actionKey];

    const pretty = humanizeWords(actionKey);
    if (identity.group && pretty) {
      // Keep the title short: action only. Group is implied by wording.
      return pretty;
    }
    return pretty || "Tool";
  }

  function parseToolInput(preview) {
    if (!preview) return null;
    const text = String(preview).trim();
    if (!text) return null;
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
    } catch (_) {
      // fall through
    }
    return null;
  }

  var TOOL_PATH_KEYS = [
    "path",
    "file_path",
    "filePath",
    "filepath",
    "file",
    "target_notebook",
    "target",
    "entry",
    "name",
  ];

  function isFilePathTool(name) {
    const key = normalizeToolKey(name);
    const identity = parseToolIdentity(name);
    const actionKey = identity.action || identity.leaf || key;
    return (
      /^(read|write|edit|delete|get_file|write_file|delete_file|strreplace|search_replace|create_artifact|apply_patch|hashline)$/.test(actionKey) ||
      /^(read|write|edit|delete|strreplace|search_replace|apply_patch|hashline)$/.test(key)
    );
  }

  function unescapeJsonString(value) {
    try {
      return JSON.parse('"' + value + '"');
    } catch (_) {
      return String(value || "");
    }
  }

  function normalizeToolFilePath(pathValue) {
    let value = String(pathValue || "").trim();
    if (!value) return "";
    if (value.indexOf("file://") === 0) {
      try {
        value = decodeURIComponent(value.slice("file://".length));
      } catch (_) {
        value = value.slice("file://".length);
      }
      if (/^\/[A-Za-z]:/.test(value)) value = value.slice(1);
    }
    return value.trim();
  }

  function extractHashlinePaths(text) {
    const src = String(text || "");
    const out = [];
    const re = /\[\s*([^\]\n#]+?)\s*#[0-9A-Fa-f]{4,}\s*\]/g;
    let match;
    while ((match = re.exec(src))) {
      const value = match[1] ? match[1].trim().replace(/^["']|["']$/g, "") : "";
      if (value) out.push(value);
    }
    return out;
  }

  function extractHashlinePath(text) {
    const all = extractHashlinePaths(text);
    return all.length ? all[0] : "";
  }

  function parseLineSelector(sel) {
    if (!sel) return {};
    const first = String(sel).split(",")[0].trim();
    if (!first || /^(raw|conflicts)$/i.test(first)) return {};
    if (!/^(\d+)(?:([-+])(\d+))?$/.test(first)) return {};
    const m = first.match(/^(\d+)(?:([-+])(\d+))?$/);
    const start = parseInt(m[1], 10);
    if (!Number.isFinite(start) || start < 1) return {};
    if (!m[2] || !m[3]) return { line: start };
    const rhs = parseInt(m[3], 10);
    if (!Number.isFinite(rhs)) return { line: start };
    if (m[2] === "+") {
      if (rhs < 1) return { line: start };
      return { line: start, endLine: start + rhs - 1 };
    }
    if (rhs < start) return { line: start };
    return { line: start, endLine: rhs };
  }

  function splitPathAndSelector(raw) {
    let path = String(raw || "").trim();
    const sels = [];
    for (let i = 0; i < 2; i += 1) {
      const idx = path.lastIndexOf(":");
      if (idx <= 0) break;
      const maybe = path.slice(idx + 1);
      if (!/^(raw|conflicts|\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*)$/i.test(maybe)) break;
      sels.unshift(maybe);
      path = path.slice(0, idx);
    }
    const range = parseLineSelector(sels.join(":") || "");
    return { path: path, line: range.line, endLine: range.endLine };
  }

  function extractHashlineOpRange(text) {
    const re = /\b(?:SWAP(?:\.BLK)?|DEL(?:\.BLK)?|INS(?:\.BLK)?\.(?:PRE|POST)|INS\.(?:PRE|POST))\s+(\d+)(?:\.=(\d+))?/g;
    let line;
    let endLine;
    let match;
    const src = String(text || "");
    while ((match = re.exec(src))) {
      const start = parseInt(match[1], 10);
      const end = match[2] ? parseInt(match[2], 10) : start;
      if (!Number.isFinite(start) || start < 1) continue;
      line = line == null ? start : Math.min(line, start);
      const capped = Number.isFinite(end) && end >= start ? end : start;
      endLine = endLine == null ? capped : Math.max(endLine, capped);
    }
    if (line == null) return {};
    return endLine && endLine !== line ? { line: line, endLine: endLine } : { line: line };
  }

  function extractHashlineRefs(text) {
    const src = String(text || "");
    const refs = [];
    const re = /\[\s*([^\]\n#]+?)\s*#[0-9A-Fa-f]{4,}\s*\]/g;
    const matches = [];
    let match;
    while ((match = re.exec(src))) matches.push(match);
    if (!matches.length) {
      const paths = extractHashlinePaths(src);
      const range = extractHashlineOpRange(src);
      for (let i = 0; i < paths.length; i += 1) {
        refs.push({ path: paths[i], line: range.line, endLine: range.endLine });
      }
      return refs;
    }
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i];
      const path = m[1] ? m[1].trim().replace(/^["']|["']$/g, "") : "";
      if (!path) continue;
      const bodyStart = m.index + m[0].length;
      const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : src.length;
      const range = extractHashlineOpRange(src.slice(bodyStart, bodyEnd));
      refs.push({ path: path, line: range.line, endLine: range.endLine });
    }
    return refs;
  }

  function pushToolFileRef(refs, ref) {
    const path = normalizeToolFilePath(ref && ref.path);
    if (!path) return;
    const next = { path: path };
    if (ref.line && ref.line >= 1) {
      next.line = Math.floor(ref.line);
      if (ref.endLine && ref.endLine >= next.line) next.endLine = Math.floor(ref.endLine);
    }
    for (let i = 0; i < refs.length; i += 1) {
      if (refs[i].path === next.path) {
        if (next.line != null) {
          if (refs[i].line == null) {
            refs[i].line = next.line;
            refs[i].endLine = next.endLine;
          } else {
            const start = Math.min(refs[i].line, next.line);
            const end = Math.max(refs[i].endLine || refs[i].line, next.endLine || next.line);
            refs[i].line = start;
            if (end !== start) refs[i].endLine = end;
            else delete refs[i].endLine;
          }
        }
        return;
      }
    }
    refs.push(next);
  }

  function positiveLine(value) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value);
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const n = parseInt(value.trim(), 10);
      if (n >= 1) return n;
    }
    return null;
  }

  function collectToolFileRefsFromPreview(previewText) {
    const refs = [];
    const obj = parseToolInput(previewText);
    if (!obj) {
      const text = String(previewText || "");
      if (/\[\s*[^\]\n#]+?\s*#[0-9A-Fa-f]{4,}\s*\]/.test(text) || /\b(?:SWAP|DEL|INS\.)/.test(text)) {
        extractHashlineRefs(text).forEach(function (ref) { pushToolFileRef(refs, ref); });
      } else {
        const split = splitPathAndSelector(text);
        if (split.path) pushToolFileRef(refs, split);
      }
      return refs;
    }

    const offset = positiveLine(obj.offset != null ? obj.offset : (obj.startLine != null ? obj.startLine : (obj.start_line != null ? obj.start_line : obj.line)));
    const limit = positiveLine(obj.limit);
    const endLineField = positiveLine(obj.endLine != null ? obj.endLine : (obj.end_line != null ? obj.end_line : obj.to));
    let fieldRange = {};
    if (offset != null) {
      fieldRange = {
        line: offset,
        endLine: endLineField && endLineField >= offset ? endLineField : (limit != null ? offset + limit - 1 : undefined),
      };
    } else if (typeof obj.sel === "string") {
      fieldRange = parseLineSelector(obj.sel);
    }

    for (let i = 0; i < TOOL_PATH_KEYS.length; i += 1) {
      const value = obj[TOOL_PATH_KEYS[i]];
      if (typeof value !== "string" || !value.trim()) continue;
      const split = splitPathAndSelector(value);
      pushToolFileRef(refs, {
        path: split.path,
        line: split.line || fieldRange.line,
        endLine: split.endLine || fieldRange.endLine,
      });
    }

    ["input", "_input", "patch", "diff"].forEach(function (key) {
      if (typeof obj[key] === "string" && obj[key].trim()) {
        extractHashlineRefs(obj[key]).forEach(function (ref) { pushToolFileRef(refs, ref); });
      }
    });
    if (Array.isArray(obj.paths)) {
      obj.paths.forEach(function (item) {
        if (typeof item === "string") {
          const split = splitPathAndSelector(item);
          if (split.path) pushToolFileRef(refs, split);
        }
      });
    }
    if (Array.isArray(obj.edits)) {
      obj.edits.forEach(function (edit) {
        if (edit && typeof edit === "object") {
          // Recurse via JSON preview for nested edit objects.
          collectToolFileRefsFromPreview(JSON.stringify(edit)).forEach(function (ref) {
            pushToolFileRef(refs, ref);
          });
        }
      });
    }
    return refs;
  }

  function pickToolPathFromObject(obj) {
    if (!obj || typeof obj !== "object") return "";
    for (let i = 0; i < TOOL_PATH_KEYS.length; i += 1) {
      const value = obj[TOOL_PATH_KEYS[i]];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    const nestedKeys = ["input", "_input", "patch", "diff"];
    for (let i = 0; i < nestedKeys.length; i += 1) {
      const nested = obj[nestedKeys[i]];
      if (typeof nested === "string" && nested.trim()) {
        const fromHashline = extractHashlinePath(nested);
        if (fromHashline) return fromHashline;
      }
    }
    if (Array.isArray(obj.paths)) {
      for (let i = 0; i < obj.paths.length; i += 1) {
        if (typeof obj.paths[i] === "string" && obj.paths[i].trim()) {
          return obj.paths[i].trim();
        }
      }
    }
    if (Array.isArray(obj.edits)) {
      for (let i = 0; i < obj.edits.length; i += 1) {
        const edit = obj.edits[i];
        if (edit && typeof edit === "object") {
          const nested = pickToolPathFromObject(edit);
          if (nested) return nested;
        }
      }
    }
    return "";
  }

  function extractToolFilePath(name, previewText) {
    if (!isFilePathTool(name)) return "";
    const refs = collectToolFileRefsFromPreview(previewText);
    return refs.length ? refs[0].path : "";
  }

  function formatToolFilePath(pathValue, line, endLine) {
    const value = normalizeToolFilePath(pathValue);
    if (!value) return "";
    const display = value.replace(/\\/g, "/");
    const parts = display.split("/").filter(Boolean);
    const base = parts.length ? parts[parts.length - 1] : display;
    if (line && line >= 1) {
      if (endLine && endLine > line) return base + ":" + line + "-" + endLine;
      return base + ":" + line;
    }
    return base;
  }

  function fileChipIcon() {
    return (
      '<svg class="file-link-icon" viewBox="0 0 16 16" aria-hidden="true">' +
        '<path fill="currentColor" d="M9.5 1.1H4.75A1.75 1.75 0 0 0 3 2.85v10.3c0 .97.78 1.75 1.75 1.75h6.5c.97 0 1.75-.78 1.75-1.75V5.6L9.5 1.1zm.25 1.48L12.4 5.2H9.75a.5.5 0 0 1-.5-.5V2.58zM4.75 13.4a.25.25 0 0 1-.25-.25V2.85c0-.14.11-.25.25-.25H8v2.6A2 2 0 0 0 10 7.2h2.25v5.95a.25.25 0 0 1-.25.25h-7.25z"/>' +
      "</svg>"
    );
  }

  function folderChipIcon() {
    return (
      '<svg class="file-link-icon" viewBox="0 0 16 16" aria-hidden="true">' +
        '<path fill="currentColor" d="M1.75 3.5A1.75 1.75 0 0 1 3.5 1.75h2.69c.35 0 .68.14.92.38l.8.8c.12.12.28.19.45.19H12.5A1.75 1.75 0 0 1 14.25 4.9v7.6A1.75 1.75 0 0 1 12.5 14.25h-9A1.75 1.75 0 0 1 1.75 12.5V3.5zm1.5 0v9h9v-7.6H8.36a1.75 1.75 0 0 1-1.24-.51l-.8-.8H3.5a.25.25 0 0 0-.25.25z"/>' +
      "</svg>"
    );
  }

  function renderFileLink(refOrPath) {
    const ref = typeof refOrPath === "string" ? { path: refOrPath } : (refOrPath || {});
    const full = normalizeToolFilePath(ref.path);
    if (!full) return "";
    const line = ref.line && ref.line >= 1 ? Math.floor(ref.line) : 0;
    const endLine = ref.endLine && ref.endLine >= line ? Math.floor(ref.endLine) : 0;
    const display = formatToolFilePath(full, line, endLine);
    const title = line
      ? full + ":" + line + (endLine && endLine !== line ? "-" + endLine : "")
      : full;
    return (
      '<button type="button" class="file-link" data-action="open-file" data-path="' +
        escapeHtml(full) +
        '"' +
        (line ? ' data-line="' + line + '"' : "") +
        (endLine && endLine !== line ? ' data-end-line="' + endLine + '"' : "") +
        ' title="' + escapeHtml(title) + '">' +
        fileChipIcon() +
        '<span class="file-link-label">' + escapeHtml(display) + '</span>' +
      "</button>"
    );
  }

  function toolSummary(name, inputPreview) {
    const obj = parseToolInput(inputPreview);
    const key = normalizeToolKey(name);
    const identity = parseToolIdentity(name);
    const actionKey = identity.action || identity.leaf || key;
    if (!obj) {
      const one = String(inputPreview || "").replace(/\s+/g, " ").trim();
      return one.length > 72 ? one.slice(0, 72) + "…" : one;
    }
    const pick = function () {
      for (let i = 0; i < arguments.length; i += 1) {
        const v = obj[arguments[i]];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
      return "";
    };
    let value = "";
    if (key === "bash" || key === "shell" || actionKey === "bash" || actionKey === "shell") {
      value = pick("command", "cmd");
      if (/^\s*ls\b/.test(value)) return value;
    } else if (actionKey === "grep" || key === "grep") {
      value = pick("pattern", "query", "path");
    } else if (actionKey === "glob" || key === "glob") {
      value = pick("path", "glob_pattern", "pattern");
    } else if (
      /^(read|write|edit|delete|get_file|write_file|delete_file|strreplace|search_replace|apply_patch|hashline)$/.test(actionKey) ||
      /^(read|write|edit|delete|strreplace|search_replace|apply_patch|hashline)$/.test(key)
    ) {
      value = pick("path", "file_path", "filePath", "filepath", "file", "target_notebook", "target", "entry", "name");
      if (!value) value = extractHashlinePath(pick("input", "_input", "patch") || "");
      if (value) value = formatToolFilePath(value);
    } else if (/navigate|screenshot|snapshot|click|fill|type|scroll|wait/.test(actionKey)) {
      value = pick("url", "uri", "selector", "ref", "text", "query", "i", "name", "path");
    } else if (/artifact|project|run|file/.test(actionKey)) {
      value = pick("entry", "path", "name", "project", "runId", "url", "i");
      if (value) {
        const parts = value.split(/[\\/]/);
        if (parts.length > 2) value = parts.slice(-2).join("/");
      }
    } else {
      value = pick("path", "url", "uri", "entry", "query", "pattern", "command", "name", "selector", "text", "i");
    }
    if (!value) {
      try {
        value = JSON.stringify(obj);
      } catch (_) {
        value = String(inputPreview || "");
      }
    }
    value = value.replace(/\s+/g, " ").trim();
    return value.length > 72 ? value.slice(0, 72) + "…" : value;
  }

  function statusBadge(status) {
    const s = String(status || "done");
    if (s === "done") {
      return '<span class="badge done" title="Done">✓</span>';
    }
    if (s === "error") {
      return '<span class="badge error" title="Error">!</span>';
    }
    return '<span class="badge running" title="Running"><span class="badge-dot"></span></span>';
  }

  function renderPart(part, msg, partIndex) {
    if (part.kind === "thinking") {
      if (state.showThinking === false) return "";
      const isLive = isThinkingLive(part, msg);
      const collapseId = thinkingCollapseId(msg, partIndex);
      const openAttr = collapseOpenAttr(collapseId, isLive);
      const liveClass = isLive ? " live" : "";
      const streamClass = isLive ? " streaming" : "";
      const label = thinkingLabel(part, isLive, collapseId);
      const body = escapeHtml(cleanThinkingText(part.text || ""));
      const snippet = latestThinkingSnippet(part.text || "");
      return (
        '<details class="collapse thinking' + liveClass + '" data-collapse-id="' + escapeHtml(collapseId) + '"' + openAttr + '>' +
          '<summary class="collapse-summary">' +
            '<span class="collapse-row">' +
              thinkingLeadIcon(isLive) +
              '<span class="collapse-title">' + escapeHtml(label) + '</span>' +
              (snippet ? '<span class="thinking-preview">· ' + escapeHtml(snippet) + '</span>' : '<span class="thinking-preview"></span>') +
            '</span>' +
          '</summary>' +
          '<div class="collapse-body">' +
            '<pre class="thinking-body' + streamClass + '">' + body + '</pre>' +
          '</div>' +
        '</details>'
      );
    }
    if (part.kind === "tool") {
      const running = part.status === "running";
      const collapseId = JSON.stringify([state.activeTabId, state.generation, msg.id, "tool", part.id]);
      // Keep tool/command cards collapsed until the user expands them.
      const openAttr = collapseOpenAttr(collapseId, false);
      const liveClass = running ? " live" : "";
      const title = toolTitle(part.name, part.inputPreview) || (running ? "Running tool" : "Tool");
      const toolKey = normalizeToolKey(part.name);
      const toolIdentity = parseToolIdentity(part.name);
      const toolAction = toolIdentity.action || toolIdentity.leaf || toolKey;
      const isCommandTool =
        toolKey === "bash" ||
        toolKey === "shell" ||
        toolAction === "bash" ||
        toolAction === "shell";
      if (state.showTools === false) {
        return "";
      }
      if (state.showTerminal === false && isCommandTool) {
        return "";
      }
      const fileRefs = [];
      const singleFileTool = isFilePathTool(part.name);
      // Ran command should show the command text, not file hyperlinks mined from argv.
      if (!isCommandTool) {
        if (Array.isArray(part.fileRefs)) {
          for (let i = 0; i < part.fileRefs.length; i += 1) {
            pushToolFileRef(fileRefs, part.fileRefs[i]);
            if (singleFileTool && fileRefs.length >= 1) break;
          }
        }
        if ((!singleFileTool || fileRefs.length === 0) && Array.isArray(part.filePaths)) {
          for (let i = 0; i < part.filePaths.length; i += 1) {
            pushToolFileRef(fileRefs, { path: part.filePaths[i] });
            if (singleFileTool && fileRefs.length >= 1) break;
          }
        }
        // Only mine the tool input for paths. Output previews (especially Read)
        // often contain other file paths from file contents and create noisy chips.
        if (fileRefs.length === 0 || !singleFileTool) {
          collectToolFileRefsFromPreview(part.inputPreview || "").forEach(function (ref) {
            if (singleFileTool && fileRefs.length >= 1) return;
            pushToolFileRef(fileRefs, ref);
          });
        }
        if (singleFileTool && fileRefs.length > 1) {
          fileRefs.length = 1;
        }
      }
      const summary = fileRefs.length ? "" : toolSummary(part.name, part.inputPreview);
      const summaryHtml = fileRefs.length
        ? '<span class="collapse-meta">' + fileRefs.map(renderFileLink).join('<span class="file-sep"> · </span>') + '</span>'
        : (summary ? '<span class="collapse-meta">' + escapeHtml(summary) + '</span>' : "");
      let body = "";
      if (openAttr) {
        const sections = [];
        for (const [label, value] of [["Input", part.inputPreview], ["Output", part.outputPreview]]) {
          if (value) sections.push('<div class="tool-section"><div class="tool-section-label">' + label +
            '</div><pre>' + escapeHtml(value) + '</pre></div>');
        }
        if (part.outputPreview) sections.push('<button type="button" data-action="open-tool-result">Open full result</button>');
        if (!sections.length) sections.push('<span class="tool-section-label">No output yet</span>');
        body = '<div class="collapse-body tool-body">' + sections.join("") + '</div>';
      }
      const rowInner =
        '<span class="collapse-row">' +
          chevronIcon() +
          '<span class="collapse-title">' + escapeHtml(title) + '</span>' +
          summaryHtml +
          statusBadge(part.status) +
        '</span>';
      return (
        '<details class="collapse tool' + liveClass + '" data-tool-id="' + escapeHtml(part.id) + '" data-collapse-id="' + escapeHtml(collapseId) + '"' + openAttr + '>' +
          '<summary class="collapse-summary">' +
            rowInner +
          '</summary>' +
          body +
        '</details>'
      );
    }
    return '<div class="bubble">' + renderMarkdownish(part.text) + '</div>';
  }

  function renderMessageAttachments(attachments) {
    if (!attachments || attachments.length === 0) return "";
    const images = [];
    const others = [];
    attachments.forEach(function (a) {
      if (a.kind === "image") images.push(a);
      else others.push(a);
    });
    let html = "";
    if (images.length) {
      html += `<div class="msg-images">${images.map(function (a) {
        const alt = escapeHtml(a.label || "image");
        const path = escapeHtml(a.fsPath || a.path || "");
        const title = escapeHtml(a.fsPath || a.path || a.label || "Preview image");
        if (a.previewDataUrl) {
          const src = escapeHtml(a.previewDataUrl);
          return `<button type="button" class="msg-image-btn" data-action="preview-image" data-src="${src}" data-path="${path}" title="${title}">
            <img class="msg-image" src="${src}" alt="${alt}" />
          </button>`;
        }
        const label = escapeHtml(a.label || a.path || a.fsPath || "image");
        return `<button type="button" class="msg-image-fallback" data-action="preview-image" data-path="${path}" title="${title}">
          <span class="att-icon">${kindIcon("image")}</span>
          <span class="att-label">${label}</span>
        </button>`;
      }).join("")}</div>`;
    }
    if (others.length) {
      html += `<div class="msg-atts">${others.map(function (a) {
        const label = escapeHtml(a.label || a.path || a.fsPath || a.kind || "file");
        const title = escapeHtml(a.fsPath || a.path || a.label || "");
        return `<span class="msg-att ${escapeHtml(a.kind || "file")}" title="${title}">
          <span class="att-icon">${kindIcon(a.kind)}</span>
          <span class="att-label">${label}</span>
        </span>`;
      }).join("")}</div>`;
    }
    return html;
  }


  function getLastActionDescription(msg) {
    if (!msg || !msg.parts || !msg.parts.length) {
      return "Thinking…";
    }
    const last = msg.parts[msg.parts.length - 1];
    if (!last) return "Working…";
    if (last.kind === "thinking") {
      if (state.showThinking === false) return "Working…";
      const text = cleanThinkingText(last.text || "").trim();
      if (!text) return "Thinking…";
      const lines = text.split(/\r?\n/).filter(function (l) { return l.trim().length > 0; });
      const lastLine = lines.length ? lines[lines.length - 1].trim() : "";
      if (lastLine && lastLine.length > 50) {
        return "Thinking: " + lastLine.slice(0, 48) + "…";
      }
      return lastLine ? "Thinking: " + lastLine : "Thinking…";
    }
    if (last.kind === "tool") {
      const toolName = last.name || "tool";
      if (state.showTools === false || (state.showTerminal === false && /(?:^|[.:/])(?:bash|shell)$/i.test(toolName))) return "Working…";
      if (last.status === "running") {
        const preview = (last.inputPreview || "").trim().replace(/\s+/g, " ");
        if (preview) {
          const short = preview.length > 36 ? preview.slice(0, 34) + "…" : preview;
          return "Running " + toolName + ": " + short;
        }
        return "Running " + toolName + "…";
      }
      return (last.status === "error" ? "Failed " : "Completed ") + toolName + " · next step…";
    }
    if (last.kind === "text") {
      return "Responding…";
    }
    return "Working…";
  }

  function turnProgressHtml(msg) {
    if (!msg || !msg.streaming) return "";
    const elapsedMs = Math.max(0, Date.now() - (msg.createdAt || Date.now()));
    const timeStr = formatDuration(elapsedMs) || "<1s";
    const actionLabel = getLastActionDescription(msg);
    return (
      '<div class="turn-progress" data-turn-id="' + escapeHtml(msg.id) + '">' +
        '<span class="turn-progress-spinner" aria-hidden="true"></span>' +
        '<span class="turn-progress-time">' + escapeHtml(timeStr) + '</span>' +
        '<span class="turn-progress-dot">·</span>' +
        '<span class="turn-progress-label">' + escapeHtml(actionLabel) + '</span>' +
      '</div>'
    );
  }

  function isOmpActive() {
    return state.status.state === "busy" || Boolean(state.messages.at(-1)?.streaming);
  }

  function getActiveTurnDescription() {
    const transcript = getTranscriptMessages();
    const last = transcript.length ? transcript[transcript.length - 1] : null;
    if (!last?.streaming && state.status.detail) return state.status.detail;
    if (!last || last.role !== "assistant") {
      return state.status && state.status.detail ? state.status.detail : "Thinking…";
    }
    return getLastActionDescription(last);
  }

  function renderActiveStatusBar() {
    if (!activeStatusBarEl) return;
    const active = isOmpActive();
    if (!active) {
      activeStatusBarEl.hidden = true;
      activeTurnStartMs = 0;
      return;
    }
    if (!activeTurnStartMs) {
      const transcript = getTranscriptMessages();
      const last = transcript.length ? transcript[transcript.length - 1] : null;
      activeTurnStartMs = last && last.createdAt ? last.createdAt : Date.now();
    }
    activeStatusBarEl.hidden = false;
    const elapsedMs = Math.max(0, Date.now() - activeTurnStartMs);
    const timeStr = formatDuration(elapsedMs) || "<1s";
    if (activeStatusTimeEl && activeStatusTimeEl.textContent !== timeStr) {
      activeStatusTimeEl.textContent = timeStr;
    }
    const actionDesc = getActiveTurnDescription();
    if (activeStatusLabelEl && activeStatusLabelEl.textContent !== actionDesc) {
      activeStatusLabelEl.textContent = actionDesc;
    }
  }

  let turnProgressTimer = null;
  function syncTurnProgressTimer() {
    const isBusy = isOmpActive();
    const hasStreaming = Boolean(document.querySelector(".turn-progress"));
    renderActiveStatusBar();
    if (!isBusy && !hasStreaming) {
      if (turnProgressTimer) {
        clearInterval(turnProgressTimer);
        turnProgressTimer = null;
      }
      return;
    }
    if (turnProgressTimer) return;
    turnProgressTimer = setInterval(function () {
      const isNowBusy = isOmpActive();
      const nodes = document.querySelectorAll(".turn-progress");
      renderActiveStatusBar();
      if (!isNowBusy && !nodes.length) {
        clearInterval(turnProgressTimer);
        turnProgressTimer = null;
        return;
      }
      nodes.forEach(function (el) {
        const id = el.getAttribute("data-turn-id");
        const msg = liveMessages.get(id);
        if (!msg || !msg.streaming) {
          el.remove();
          return;
        }
        const timeEl = el.querySelector(".turn-progress-time");
        const labelEl = el.querySelector(".turn-progress-label");
        const elapsedMs = Math.max(0, Date.now() - (msg.createdAt || Date.now()));
        const timeStr = formatDuration(elapsedMs) || "<1s";
        if (timeEl && timeEl.textContent !== timeStr) {
          timeEl.textContent = timeStr;
        }
        const nextAction = getLastActionDescription(msg);
        if (labelEl && labelEl.textContent !== nextAction) {
          labelEl.textContent = nextAction;
        }
      });
    }, 500);
    if (typeof turnProgressTimer.unref === "function") turnProgressTimer.unref();
  }

  function generatingHtml(msg) {
    const elapsedMs = msg ? Math.max(0, Date.now() - (msg.createdAt || Date.now())) : 0;
    const timeStr = formatDuration(elapsedMs) || "<1s";
    return (
      '<div class="turn-progress generating">' +
        '<span class="turn-progress-spinner" aria-hidden="true"></span>' +
        '<span class="turn-progress-time">' + escapeHtml(timeStr) + '</span>' +
        '<span class="turn-progress-dot">·</span>' +
        '<span class="turn-progress-label">Thinking…</span>' +
      '</div>'
    );
  }

  function shouldShowGeneratingPlaceholder() {
    if (!state.status || state.status.state !== "busy") return false;
    const transcript = getTranscriptMessages();
    if (!transcript.length) return false;

    let lastUserIdx = -1;
    for (let i = transcript.length - 1; i >= 0; i -= 1) {
      if (transcript[i] && transcript[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return false;

    for (let i = lastUserIdx + 1; i < transcript.length; i += 1) {
      const msg = transcript[i];
      if (!msg || msg.role !== "assistant") continue;
      // Assistant shell already renders its own Generating… fallback when parts
      // are still empty; only the no-assistant gap needs an external row.
      return false;
    }
    // Busy after the user message, but omp has not emitted the first part yet.
    return true;
  }

  function syncGeneratingPlaceholder() {
    if (!messagesEl) return;
    const existing = messagesEl.querySelector(":scope > .generating");
    if (shouldShowGeneratingPlaceholder()) {
      if (!existing) {
        messagesEl.insertAdjacentHTML("beforeend", generatingHtml());
      }
    } else if (existing) {
      existing.remove();
    }
  }
  function renderAdvisoryCard(noteText, advisorName, severity) {
    const sev = String(severity || "concern").toLowerCase();
    const adv = escapeHtml(advisorName || "Advisor");
    const bodyHtml = renderMarkdownish(noteText || "");
    return (
      '<div class="advisory-card severity-' + escapeHtml(sev) + '">' +
        '<div class="advisory-header">' +
          '<span class="advisory-icon">👁</span>' +
          '<span class="advisory-title">' + adv + '</span>' +
          '<span class="advisory-badge ' + escapeHtml(sev) + '">' + escapeHtml(sev) + '</span>' +
        '</div>' +
        '<div class="advisory-body">' + bodyHtml + '</div>' +
      '</div>'
    );
  }

  function messagePartHtml(msg, part, index) {
    if (!part) return "";
    let html;
    if (part.kind === "text") {
      if (!part.text.trim() && !part.textTruncated && !msg.streaming) return "";
      const body = renderMarkdownish(part.text);
      if (!body && !part.textTruncated) return "";
      const streaming = msg.streaming && index === (msg.partOffset || 0) + msg.parts.length - 1;
      html = `<div class="bubble${streaming ? " streaming" : ""}">${body}</div>`;
    } else html = renderPart(part, msg, index);
    if (!html) return "";
    if (part.textTruncated) html += '<button type="button" data-action="open-message">Open full message</button>';
    const key = part.kind === "tool" ? "tool:" + part.id : part.kind + ":" + index;
    return `<div class="message-part" data-key="${escapeHtml(key)}" data-index="${index}">${html}</div>`;
  }

  function renderMessage(msg) {
    if (msg.role === "system") {
      const rawText = (msg.parts || []).map(function (p) { return p.text || ""; }).join("");
      if (rawText.indexOf("<advisory") >= 0) {
        const advRegex = /<advisory(?:\s+advisor="([^"]*)")?(?:\s+severity="([^"]*)")?[^>]*>([\s\S]*?)<\/advisory>/gi;
        let advMatch;
        let advCards = "";
        while ((advMatch = advRegex.exec(rawText)) !== null) {
          advCards += renderAdvisoryCard(advMatch[3].trim(), advMatch[1] || "default", advMatch[2] || "concern");
        }
        if (advCards) {
          return `<article class="msg system advisory" data-id="${escapeHtml(msg.id)}">${advCards}</article>`;
        }
      }
    }
    const partsHtml = msg.parts.map((part, i) => messagePartHtml(msg,part,(msg.partOffset || 0) + i)).join("");

    const attachmentsHtml = renderMessageAttachments(msg.attachments);
    const end = (msg.partOffset || 0) + msg.parts.length;
    const pagers = (msg.partOffset > 0 ? `<button data-action="message-page" data-end="${msg.partOffset}">Earlier parts</button>` : "") +
      (end < msg.partCount ? `<button data-action="message-page" data-end="${Math.min(end + 48, msg.partCount)}">Later parts</button>` : "");

    const fallback =
      msg.role === "assistant" && msg.streaming && (!msg.parts || msg.parts.length === 0)
        ? generatingHtml(msg)
        : "";
    const progressHtml = msg.role === "assistant" && msg.streaming ? turnProgressHtml(msg) : "";

    const visibleContent = partsHtml || fallback || attachmentsHtml || pagers;
    if (!visibleContent) {
      return "";
    }
    const isSystemOk = msg.role === "system" && /enabled|success|ready|connected/i.test(partsHtml);
    const isSystemErr = msg.role === "system" && /error|failed|fault|crash/i.test(partsHtml);
    const systemStatusClass = isSystemOk ? " ok" : (isSystemErr ? " error" : "");
    return `<article class="msg ${escapeHtml(msg.role)}${systemStatusClass}" data-id="${escapeHtml(msg.id)}">
      <div class="role">${escapeHtml(msg.role)}</div>
      ${pagers}${attachmentsHtml}${partsHtml || fallback}
      ${progressHtml}
    </article>`;
  }

  function kindIcon(kind) {
    if (kind === "folder") return "📁";
    if (kind === "image") return "🖼";
    if (kind === "selection") return "✂";
    if (kind === "context") return "📄";
    return "📄";
  }

  function renderAttachments() {
    if (!attachmentsEl) return;
    const visible = (state.attachments || []).filter(function (a) {
      // Images render as inline chips inside the composer.
      return a && a.kind !== "image";
    });
    if (visible.length === 0) {
      attachmentsEl.innerHTML = "";
      return;
    }
    attachmentsEl.innerHTML = visible
      .map(function (a) {
        const isImagePreview = a.kind === "image" && a.previewDataUrl;
        const path = escapeHtml(a.fsPath || a.path || "");
        const thumb = a.previewDataUrl
          ? `<img class="att-thumb" src="${a.previewDataUrl}" alt="" data-action="preview-image" data-src="${a.previewDataUrl}" data-path="${path}" title="Preview image" />`
          : `<span class="att-icon">${kindIcon(a.kind)}</span>`;
        const cls = a.kind === "context" ? "att context" : `att ${escapeHtml(a.kind || "file")}`;
        const label = isImagePreview ? "" : `<span class="att-label">${escapeHtml(a.label)}</span>`;
        return `<span class="${cls}" data-id="${a.id}" title="${escapeHtml(a.fsPath || a.path || a.label)}">
          ${thumb}
          ${label}
          <button data-action="remove-att" title="Remove">×</button>
        </span>`;
      })
      .join("");
  }


  function formatTokens(n) {
    const num = Number(n) || 0;
    if (num >= 1000000) {
      const v = num / 1000000;
      return (Math.round(v * 10) / 10) + "M";
    }
    if (num >= 1000) return Math.round(num / 1000) + "k";
    return String(Math.round(num));
  }

  function shortModelName(name) {
    const raw = String(name || "Model");
    // Keep labels compact like Cursor.
    return raw
      .replace(/^Cursor\s+/i, "")
      .replace(/^Claude\s+/i, "Claude ")
      .trim();
  }

  function updateUsage() {
    const usage = state.contextUsage;
    if (usageLabel == null || usageBtn == null) return;
    if (usage == null || !usage.contextWindow) {
      usageLabel.textContent = "0%";
      usageBtn.title = "Context usage this session";
      usageBtn.classList.remove("warn", "critical");
      if (usageProgress) {
        usageProgress.style.strokeDashoffset = String(2 * Math.PI * 11);
      }
      return;
    }
    const pct = Math.max(0, Math.min(100, Number(usage.percent) || 0));
    const label = pct < 1 ? pct.toFixed(2) + "%" : pct.toFixed(1) + "%";
    usageLabel.textContent = label;
    usageBtn.title =
      "Context: " +
      formatTokens(usage.tokens) +
      " / " +
      formatTokens(usage.contextWindow) +
      " (" +
      label +
      ")";
    usageBtn.classList.toggle("warn", pct >= 70 && pct < 90);
    usageBtn.classList.toggle("critical", pct >= 90);
    if (usageProgress) {
      const c = 2 * Math.PI * 11;
      const offset = c * (1 - pct / 100);
      usageProgress.style.strokeDasharray = String(c);
      usageProgress.style.strokeDashoffset = String(offset);
    }
  }

  function updateChrome() {
    const status = state.status || { state: "starting" };
    if (statusDot) {
      statusDot.className = `status-dot ${status.state || ""}`;
      statusDot.title = status.detail || status.state || "";
    }
    if (modelLabel) modelLabel.textContent = shortModelName(state.model || "Model");
    if (modelBtn) modelBtn.title = "Model: " + (state.model || "Default");
    if (thinkingLabelEl) {
      if (state.reasoningSupported === false) {
        thinkingLabelEl.textContent = "off";
      } else {
        const lvl = state.thinkingLevel && state.thinkingLevel.trim() ? state.thinkingLevel.trim() : "auto";
        thinkingLabelEl.textContent = lvl;
      }
    }
    if (thinkingBtn) {
      if (state.reasoningSupported === false) {
        thinkingBtn.classList.add("disabled");
        thinkingBtn.title = "Model does not support reasoning";
      } else {
        thinkingBtn.classList.remove("disabled");
        thinkingBtn.title = "Reasoning level: " + (state.thinkingLevel || "auto");
      }
    }
    if (approvalLabelEl) approvalLabelEl.textContent = approvalNames[state.approvalMode] || "Approval";
    if (approvalBtn) approvalBtn.title = state.approvalMode ? "Approval mode: " + state.approvalMode : "Approval mode unavailable";
    if (greetingTitle) {
      greetingTitle.textContent = state.displayName
        ? `How can I help you, ${state.displayName}?`
        : "How can I help you?";
    }
    updateUsage();
  }


  let tabsSignature = "";

  function tabCloseIcon() {
    return (
      '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<path fill="currentColor" d="M8 8.71L3.29 4 2 5.29 6.71 10 2 14.71 3.29 16 8 11.29 12.71 16 14 14.71 9.29 10 14 5.29 12.71 4 8 8.71z"/>' +
      '</svg>'
    );
  }

  function tabShowsSpinner(tab) {
    return !!(tab && (tab.busy || tab.status === "starting"));
  }

  function buildTabHtml(tab, activeId) {
    const active = tab.id === activeId ? " active" : "";
    const busy = tabShowsSpinner(tab) ? " busy" : "";
    return (
      '<div class="tab' + active + busy + '" role="tab" tabindex="0" aria-selected="' + (tab.id === activeId ? "true" : "false") + '" data-tab-id="' + escapeHtml(tab.id) + '" title="' + escapeHtml(tab.title) + '">' +
        '<span class="tab-label"><span class="tab-title">' + escapeHtml(tab.title) + '</span></span>' +
        '<button type="button" class="tab-close" data-action="close-tab" title="Close" aria-label="Close">' +
          tabCloseIcon() +
        '</button>' +
      '</div>'
    );
  }

  function ensureActiveTabVisible() {
    if (!tabsEl) return;
    const active = tabsEl.querySelector(".tab.active");
    if (!active || typeof active.scrollIntoView !== "function") return;
    active.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  function renderTabs() {
    if (!tabsEl) return;
    const tabs = state.tabs || [];
    const activeId = state.activeTabId || "";
    const signature =
      tabs
        .map(function (tab) {
          return tab.id + "\0" + tab.title + "\0" + (tabShowsSpinner(tab) ? "1" : "0");
        })
        .join("\n") +
      "\n@" +
      activeId;
    if (signature === tabsSignature) return;

    const existing = Array.prototype.slice.call(tabsEl.children);
    const sameOrder =
      existing.length === tabs.length &&
      tabs.every(function (tab, i) {
        return existing[i] && existing[i].getAttribute("data-tab-id") === tab.id;
      });

    if (sameOrder) {
      tabs.forEach(function (tab, i) {
        const el = existing[i];
        el.classList.toggle("active", tab.id === activeId);
        el.classList.toggle("busy", tabShowsSpinner(tab));
        el.setAttribute("aria-selected", tab.id === activeId ? "true" : "false");
        el.title = tab.title;
        const titleEl = el.querySelector(".tab-title");
        if (titleEl && titleEl.textContent !== tab.title) titleEl.textContent = tab.title;
      });
      tabsSignature = signature;
      ensureActiveTabVisible();
      return;
    }

    tabsEl.innerHTML = tabs
      .map(function (tab) {
        return buildTabHtml(tab, activeId);
      })
      .join("");
    tabsSignature = signature;
    ensureActiveTabVisible();
  }

  // Reconcile by durable message and by part key. Never move a matching node
  // unnecessarily: moving it detaches the user's native selection and focus.
  function reconcile(node, next) {
    if (node.isEqualNode(next)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      if (next.data.startsWith(node.data)) node.appendData(next.data.slice(node.length));
      else node.data = next.data;
      return;
    }
    for (const attr of Array.from(node.attributes)) {
      if (attr.name === "open" && node.tagName === "DETAILS" && !node.hasAttribute("data-collapse-id")) continue;
      if (!next.hasAttribute(attr.name)) node.removeAttribute(attr.name);
    }
    for (const attr of next.attributes) if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
    if (node.tagName === "ARTICLE" || node.classList.contains("bubble")) {
      const keys = new Set(Array.from(next.children, child => child.dataset.key).filter(Boolean));
      for (const child of Array.from(node.children)) if (child.dataset.key && !keys.has(child.dataset.key)) child.remove();
    }
    let cursor = node.firstChild;
    for (const child of Array.from(next.childNodes)) {
      if (cursor && cursor.nodeName === child.nodeName && cursor.dataset?.key === child.dataset?.key) {
        reconcile(cursor, child);
        cursor = cursor.nextSibling;
      } else {
        // Remove filtered parts without removing the sibling that retained focus.
        const key = child.dataset?.key;
        const match = key && Array.from(node.children).find(n => n.dataset.key === key);
        if (match) { if (match !== cursor) node.insertBefore(match, cursor); reconcile(match, child); }
        else node.insertBefore(child, cursor);
      }
    }
    while (cursor) { const nextSibling = cursor.nextSibling; cursor.remove(); cursor = nextSibling; }
  }

  function schedule() {
    if (!frameId && !document.hidden) frameId = requestAnimationFrame(draw);
  }
  function render() {
    chromeDirty = true;
    schedule();
  }
  function draw() {
    frameId = 0;
    if (document.hidden) return;
    try {
      const updateContext = chromeDirty || windowDirty;
      if (chromeDirty) {
        updateChrome();
        renderTabs();
        const interactable = state.status.state === "busy" || state.status.state === "ready";
        updateSendButton();
        setComposerEnabled(interactable);
        for (const btn of [togglesBtn,attachBtn,attachFilesBtn,attachFolderBtn,modelBtn,thinkingBtn,approvalBtn,usageBtn,queueToggleEl])
          if (btn) btn.disabled = !interactable || (btn === thinkingBtn && state.reasoningSupported === false);
        // History and the session menu remain available to recover from a failed launch.
        for (const btn of [newChatBtn,historyBtn,moreBtn]) if (btn) btn.disabled = !state.activeTabId;
        renderQueue();
        renderAttachments();
        renderUiQuestion();
        if (togglesPopover && !togglesPopover.hidden) renderTogglesPopover();
        chromeDirty = false;
      }

      const stick = stickToBottom;
      let anchor, top;
      if (!stick && windowDirty) {
        const bound = messagesEl.getBoundingClientRect().top;
        anchor = Array.from(messagesEl.children).find(el => el.matches("article") && liveMessages.has(el.dataset.id) && el.getBoundingClientRect().bottom > bound);
        if (anchor) top = anchor.getBoundingClientRect().top;
      }
      if (windowDirty) {
        emptyEl.classList.toggle("visible", !state.messages.length);
        messagesEl.style.display = state.messages.length ? "flex" : "none";
        if (!historyButton && (state.historyTruncated || state.messages.length >= 80)) {
          historyButton = document.createElement("button");
          historyButton.type = "button"; historyButton.className = "history-pages";
          historyButton.textContent = "Browse conversation history";
          historyButton.addEventListener("click", () => vscode.postMessage({type:"browseTranscript"}));
          messagesEl.prepend(historyButton);
        }
        if (historyButton) historyButton.hidden = !state.historyTruncated && state.messages.length < 80;
        for (const [id, node] of mounted) if (!liveMessages.has(id)) {
          node.remove(); mounted.delete(id); pages.delete(id); requestedPages.delete(id);
        }
      }
      // Text deltas and status changes to existing calls do not reparse or
      // allocate sibling text, Markdown, attachments, or expanded tool bodies.
      for (const [id, indices] of dirtyParts) {
        if (dirty.has(id)) continue;
        const message = pages.get(id) || liveMessages.get(id);
        if (!message) continue;
        const article = mounted.get(id);
        for (const index of indices) {
          const part = message.parts[index - (message.partOffset || 0)];
          const html = messagePartHtml(message, part, index);
          const old = article?.querySelector(`:scope > [data-index="${index}"]`);
          if (!html && !old) continue;
          // A hidden/empty part became visible or vice versa; reconsider
          // article insertion/removal and its placeholder exactly once.
          if (!html || !old) { dirty.add(id); break; }
          const tmp = document.createElement("template");
          tmp.innerHTML = html;
          reconcile(old, tmp.content.firstElementChild);
        }
        const label = article?.querySelector(".turn-progress-label");
        const action = label && getLastActionDescription(message);
        if (label && label.textContent !== action) label.textContent = action;
      }
      dirtyParts.clear();
      for (const id of dirty) {
        const message = pages.get(id) || liveMessages.get(id);
        if (!message) continue;
        const old = mounted.get(id);
        const html = renderMessage(message);
        if (!html) { old?.remove(); mounted.delete(id); continue; }
        const tmp = document.createElement("template");
        tmp.innerHTML = html;
        const next = tmp.content.firstElementChild;
        if (old) reconcile(old, next);
        else {
          const index = state.messages.findIndex(m => m.id === id);
          let before = null;
          for (let i=index+1; i<state.messages.length && !before; ++i) before=mounted.get(state.messages[i].id);
          messagesEl.insertBefore(next, before || null);
          mounted.set(id, next);
        }
      }
      if (windowDirty) {
        // A history/tree change may put existing IDs in a new order.
        let cursor = messagesEl.querySelector("article");
        for (const message of state.messages) {
          const el = mounted.get(message.id);
          if (!el) continue;
          if (el !== cursor) messagesEl.insertBefore(el, cursor);
          cursor = el.nextElementSibling;
        }
      }
      dirty.clear();
      windowDirty = false;
      if (updateContext) {
        syncGeneratingPlaceholder();
        renderActiveQuestion();
      }
      syncThinkingTimer();
      syncTurnProgressTimer();
      if (anchor?.isConnected) messagesEl.scrollTop += anchor.getBoundingClientRect().top - top;
      if (stick) scrollMessagesToBottom(true);
    } catch (err) {
      console.error("OMP Chat render failed", err);
      if (statusDot) {
        statusDot.className = "status-dot error";
        statusDot.title = `UI error: ${err && err.message ? err.message : err}`;
      }
    }
  }




  function getRunningUserQuestion() {
    const transcript = getTranscriptMessages();
    if (!transcript.length) return null;
    const busy = state.status && state.status.state === "busy";
    const last = transcript[transcript.length - 1];
    const streaming = Boolean(last && last.role === "assistant" && last.streaming);
    if (!busy && !streaming) return null;
    for (let i = transcript.length - 1; i >= 0; i -= 1) {
      const msg = transcript[i];
      if (!msg || msg.role !== "user" || msg.queued) continue;
      const textPart = (msg.parts || []).find(function (p) { return p && p.kind === "text" && p.text; });
      const text = textPart ? String(textPart.text || "").trim() : "";
      const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
      if (!text && !attachments.length) continue;
      return { id: msg.id, text: text, attachments: attachments };
    }
    return null;
  }

  let activeQuestionSignature = "";

  function renderActiveQuestion() {
    if (!activeQuestionEl) return;
    const q = getRunningUserQuestion();
    if (!q) {
      activeQuestionSignature = "";
      activeQuestionEl.hidden = true;
      activeQuestionEl.innerHTML = "";
      return;
    }
    const preview = q.text
      ? q.text.replace(/\s+/g, " ").trim()
      : (q.attachments.length === 1
          ? (q.attachments[0].label || "Attachment")
          : q.attachments.length + " attachments");
    const signature = q.id + "\0" + preview;
    if (signature === activeQuestionSignature && !activeQuestionEl.hidden) {
      return;
    }
    activeQuestionSignature = signature;
    activeQuestionEl.hidden = false;
    activeQuestionEl.innerHTML =
      '<div class="active-question-card" data-id="' + escapeHtml(q.id) + '">' +
        '<div class="active-question-kicker">Running</div>' +
        '<div class="active-question-text">' + escapeHtml(preview) + '</div>' +
      '</div>';
  }

  let uiQuestionSignature;
  function renderUiQuestion() {
    if (!uiQuestionEl) return;
    const q = state.uiQuestion;
    const origin = scope();
    const signature = q && JSON.stringify([origin.tabId,origin.generation,q.id]);
    if (signature === uiQuestionSignature) return;
    uiQuestionSignature = signature;
    const restoreFocus = !q && uiQuestionEl.contains(document.activeElement);
    uiQuestionEl.replaceChildren();
    uiQuestionEl.hidden = !q;
    if (q) globalThis.ompForm.render(uiQuestionEl, q, answer => {
      if (isCurrent(origin) && state.uiQuestion?.id === q.id)
        vscode.postMessage({...answer, type:"answerUiQuestion", id:q.id}, origin);
    });
    if (restoreFocus) inputEl.focus({preventScroll:true});
  }

  function basename(pathValue) {
    const parts = String(pathValue || "").split(/[\\/]/);
    return parts[parts.length - 1] || pathValue;
  }

  function isComposerEmpty() {
    if (getComposerText().trim().length > 0) return false;
    if (inputEl && inputEl.querySelector(".image-chip")) return false;
    return true;
  }

  function syncComposerEmptyState() {
    if (!inputEl) return;
    inputEl.classList.toggle("is-empty", isComposerEmpty());
    updateSendButton();
  }

  function updateSendButton() {
    if (!sendBtn) return;
    const busy = state.status && state.status.state === "busy";
    const hasText = getComposerText().trim().length > 0 || (state.attachments && state.attachments.length > 0);
    const interactable = (state.status && state.status.state === "ready") || busy;
    sendBtn.disabled = !interactable;
    if (busy && !hasText) {
      sendBtn.textContent = "■";
      sendBtn.title = "Stop generating";
      sendBtn.className = "primary stop";
    } else if (busy && hasText) {
      sendBtn.textContent = "+";
      sendBtn.title = "Queue prompt (Shift-click to steer)";
      sendBtn.className = "primary queue";
    } else {
      sendBtn.textContent = "↑";
      sendBtn.title = "Send message";
      sendBtn.className = "primary";
    }
  }

  function setComposerEnabled(enabled) {
    if (!inputEl) return;
    inputEl.setAttribute("contenteditable", enabled ? "true" : "false");
    inputEl.setAttribute("aria-disabled", enabled ? "false" : "true");
  }

  function createComposerMentionChip(mentionPath, kind) {
    const path = String(mentionPath || "").replace(/\\/g, "/");
    const span = document.createElement("span");
    span.className = "mention-chip" + (kind === "folder" ? " folder" : "");
    span.contentEditable = "false";
    span.setAttribute("data-mention-path", path);
    span.setAttribute("data-kind", kind === "folder" ? "folder" : "file");
    span.setAttribute("title", "@" + path);
    span.innerHTML =
      (kind === "folder" ? folderChipIcon() : fileChipIcon()) +
      '<span class="file-link-label">' + escapeHtml("@" + path) + "</span>";
    return span;
  }

  function createComposerImageChip(attachment) {
    const att = attachment || {};
    const span = document.createElement("span");
    span.className = "mention-chip image-chip";
    span.contentEditable = "false";
    if (att.id) span.setAttribute("data-attachment-id", att.id);
    if (att.clientId) span.setAttribute("data-client-id", att.clientId);
    const path = att.fsPath || att.path || att.label || "";
    if (path) span.setAttribute("data-path", path);
    span.setAttribute("data-kind", "image");
    const fullLabel = att.label || path || "Image";
    // Keep the chip compact: show "Image" instead of long paste/<uuid>.png paths.
    const shortLabel = (att.label && att.label.indexOf("paste/") === 0) ? "Image" : (basename(fullLabel) || "Image");
    span.setAttribute("title", fullLabel);
    const src = att.previewDataUrl || "";
    const thumb = src
      ? '<img class="composer-image-thumb" src="' + escapeHtml(src) + '" alt="" draggable="false" />'
      : '<span class="att-icon">' + kindIcon("image") + "</span>";
    span.innerHTML =
      thumb +
      '<span class="file-link-label">' + escapeHtml(shortLabel) + "</span>" +
      '<button type="button" class="composer-chip-remove" data-action="remove-composer-image" title="Remove" tabindex="-1">×</button>';
    return span;
  }

  function insertComposerImageChip(attachment, opts) {
    const options = opts || {};
    if (!attachment || !inputEl) return null;
    if (attachment.clientId) {
      const pending = inputEl.querySelector('.image-chip[data-client-id="' + String(attachment.clientId).replace(/"/g, "") + '"]');
      if (pending) {
        if (attachment.id) pending.setAttribute("data-attachment-id", attachment.id);
        if (attachment.fsPath || attachment.path) {
          pending.setAttribute("data-path", attachment.fsPath || attachment.path);
        }
        pending.setAttribute("title", attachment.label || attachment.path || "Image");
        const img = pending.querySelector(".composer-image-thumb");
        if (img && attachment.previewDataUrl) img.setAttribute("src", attachment.previewDataUrl);
        const label = pending.querySelector(".file-link-label");
        if (label && attachment.label) label.textContent = attachment.label;
        pending.removeAttribute("data-client-id");
        syncComposerEmptyState();
        return pending;
      }
    }
    if (attachment.id) {
      const existing = inputEl.querySelector('.image-chip[data-attachment-id="' + String(attachment.id).replace(/"/g, "") + '"]');
      if (existing) return existing;
    }
    const chip = createComposerImageChip(attachment);
    const space = document.createTextNode(" ");
    if (options.atEnd) {
      inputEl.appendChild(chip);
      inputEl.appendChild(space);
    } else {
      insertComposerNodesAtCaret([chip, space]);
    }
    syncComposerEmptyState();
    return chip;
  }

  function reconcileComposerImageChips() {
    if (!inputEl) return;
    const images = (state.attachments || []).filter(function (a) { return a && a.kind === "image"; });
    const pending = {};
    images.forEach(function (a) { if (a.id) pending[a.id] = a; });
    const optimistic = [];
    Array.prototype.slice.call(inputEl.querySelectorAll(".image-chip")).forEach(function (chip) {
      const id = chip.getAttribute("data-attachment-id") || "";
      const clientId = chip.getAttribute("data-client-id") || "";
      if (id && pending[id]) {
        delete pending[id];
        return;
      }
      if (!id && clientId) {
        optimistic.push(chip);
        return;
      }
      chip.remove();
    });
    // Pair unmatched host images with optimistic paste chips to avoid duplicates.
    Object.keys(pending).forEach(function (id) {
      if (optimistic.length) {
        const chip = optimistic.shift();
        insertComposerImageChip(Object.assign({}, pending[id], {
          clientId: chip.getAttribute("data-client-id") || undefined,
        }));
        return;
      }
      insertComposerImageChip(pending[id], { atEnd: true });
    });
    syncComposerEmptyState();
  }

  function removeComposerImageChip(chip) {
    if (!chip || !inputEl || !inputEl.contains(chip)) return;
    const id = chip.getAttribute("data-attachment-id") || "";
    const next = chip.nextSibling;
    chip.remove();
    if (next && next.nodeType === Node.TEXT_NODE && /^\s$/.test(next.nodeValue || "")) {
      if (next.parentNode) next.parentNode.removeChild(next);
    }
    if (id) {
      state.attachments = (state.attachments || []).filter(function (a) { return a.id !== id; });
      vscode.postMessage({ type: "removeAttachment", id: id });
    }
    syncComposerEmptyState();
    autosize();
  }


  function serializeComposerNode(node, acc) {
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      acc.push(node.nodeValue || "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.classList && node.classList.contains("image-chip")) {
      // Images stay in attachment state; do not serialize into prompt text.
      return;
    }
    if (node.classList && node.classList.contains("mention-chip")) {
      const path = node.getAttribute("data-mention-path") || "";
      acc.push(path ? ("@" + path) : (node.textContent || ""));
      return;
    }
    if (node.tagName === "BR") {
      acc.push("\n");
      return;
    }
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      serializeComposerNode(children[i], acc);
    }
    if (node !== inputEl && (node.tagName === "DIV" || node.tagName === "P")) {
      acc.push("\n");
    }
  }

  function getComposerText() {
    if (!inputEl) return "";
    const acc = [];
    serializeComposerNode(inputEl, acc);
    return acc.join("");
  }

  function composerPlainLength(node) {
    if (!node) return 0;
    if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue || "").length;
    if (node.nodeType !== Node.ELEMENT_NODE) return 0;
    if (node.classList && node.classList.contains("image-chip")) {
      return 0;
    }
    if (node.classList && node.classList.contains("mention-chip")) {
      const path = node.getAttribute("data-mention-path") || "";
      return path ? ("@" + path).length : (node.textContent || "").length;
    }
    if (node.tagName === "BR") return 1;
    let total = 0;
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) total += composerPlainLength(children[i]);
    if (node !== inputEl && (node.tagName === "DIV" || node.tagName === "P")) total += 1;
    return total;
  }

  function getComposerCaretOffset() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !inputEl) return getComposerText().length;
    const range = sel.getRangeAt(0);
    if (!inputEl.contains(range.endContainer)) return getComposerText().length;
    const pre = range.cloneRange();
    pre.selectNodeContents(inputEl);
    pre.setEnd(range.endContainer, range.endOffset);
    const holder = document.createElement("div");
    holder.appendChild(pre.cloneContents());
    return Array.from(holder.childNodes).reduce((n, child) => n + composerPlainLength(child), 0);
  }

  function setComposerCaretOffset(offset) {
    if (!inputEl) return;
    let remaining = Math.max(0, Number(offset) || 0);
    const sel = window.getSelection();
    if (!sel) return;

    function walk(node) {
      if (remaining < 0) return true;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.nodeValue || "";
        if (remaining <= text.length) {
          const range = document.createRange();
          range.setStart(node, remaining);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          remaining = -1;
          return true;
        }
        remaining -= text.length;
        return false;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      if (node.classList && node.classList.contains("mention-chip")) {
        const len = composerPlainLength(node);
        if (remaining <= len) {
          const range = document.createRange();
          range.setStartAfter(node);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          remaining = -1;
          return true;
        }
        remaining -= len;
        return false;
      }
      if (node.tagName === "BR") {
        if (remaining <= 1) {
          const range = document.createRange();
          range.setStartAfter(node);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          remaining = -1;
          return true;
        }
        remaining -= 1;
        return false;
      }
      const children = Array.prototype.slice.call(node.childNodes);
      for (let i = 0; i < children.length; i++) {
        if (walk(children[i])) return true;
      }
      if (node !== inputEl && (node.tagName === "DIV" || node.tagName === "P")) {
        if (remaining <= 1) {
          const range = document.createRange();
          range.selectNodeContents(node);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
          remaining = -1;
          return true;
        }
        remaining -= 1;
      }
      return false;
    }

    if (!walk(inputEl)) {
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  function clearComposer() {
    if (!inputEl) return;
    inputEl.innerHTML = "";
    syncComposerEmptyState();
  }

  function setComposerText(text) {
    if (!inputEl) return;
    const raw = text == null ? "" : String(text);
    inputEl.innerHTML = "";
    if (!raw) {
      syncComposerEmptyState();
      return;
    }

    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    lines.forEach(function (line, lineIdx) {
      if (lineIdx > 0) inputEl.appendChild(document.createElement("br"));
      const re = /(^|[\s([{\"'])@([^\s\]})\"']+)/g;
      let last = 0;
      let match;
      while ((match = re.exec(line))) {
        const full = match[0];
        const lead = match[1] || "";
        const mentionPath = match[2] || "";
        const start = match.index;
        if (start > last) {
          inputEl.appendChild(document.createTextNode(line.slice(last, start)));
        }
        if (lead) inputEl.appendChild(document.createTextNode(lead));
        if (looksLikeFileMention(mentionPath)) {
          const kind = /[\\\/]$/.test(mentionPath) ? "folder" : "file";
          inputEl.appendChild(createComposerMentionChip(mentionPath, kind));
        } else {
          inputEl.appendChild(document.createTextNode("@" + mentionPath));
        }
        last = start + full.length;
      }
      if (last < line.length) {
        inputEl.appendChild(document.createTextNode(line.slice(last)));
      }
    });
    syncComposerEmptyState();
  }

  function deleteComposerRange(start, end) {
    const text = getComposerText();
    const next = text.slice(0, start) + text.slice(end);
    setComposerText(next);
    setComposerCaretOffset(start);
  }

  function insertComposerNodesAtCaret(nodes) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || (!inputEl.contains(sel.anchorNode) && sel.anchorNode !== inputEl)) {
      nodes.forEach(function (n) { inputEl.appendChild(n); });
      if (nodes.length) {
        const range = document.createRange();
        range.setStartAfter(nodes[nodes.length - 1]);
        range.collapse(true);
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    let last = null;
    // Insert in reverse so order stays correct with insertNode.
    for (let i = nodes.length - 1; i >= 0; i--) {
      range.insertNode(nodes[i]);
    }
    last = nodes[nodes.length - 1];
    if (last) {
      const after = document.createRange();
      after.setStartAfter(last);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
    }
  }

  function insertComposerMention(mentionPath, kind) {
    const path = String(mentionPath || "").replace(/\\/g, "/");
    if (!path) return;
    const chip = createComposerMentionChip(path, kind);
    const space = document.createTextNode(" ");
    insertComposerNodesAtCaret([chip, space]);
    syncComposerEmptyState();
  }

  function getTriggerAtCursor() {
    const value = getComposerText();
    const cursor = getComposerCaretOffset();
    const before = value.slice(0, cursor);

    // Slash commands: only at start of input (optional leading whitespace)
    const slash = before.match(/^\s*\/([^\s]*)$/);
    if (slash) {
      const token = slash[0].replace(/^\s*/, "");
      const start = before.length - token.length;
      return { kind: "command", query: slash[1] || "", start: start, end: cursor };
    }

    // @file mentions: token beginning with @ after start/whitespace
    const at = before.match(/(^|[\s])@([^\s]*)$/);
    if (at) {
      const query = at[2] || "";
      const start = before.length - query.length - 1; // position of @
      return { kind: "file", query: query, start: start, end: cursor };
    }
    return null;
  }

  function closeSuggest() {
    suggest.open = false;
    suggest.kind = null;
    suggest.items = [];
    suggest.active = 0;
    if (suggestEl) suggestEl.hidden = true;
    if (suggestListEl) suggestListEl.innerHTML = "";
  }

  function renderSuggest() {
    if (!suggestEl || !suggestListEl || !suggestHeaderEl) return;
    if (!suggest.open || suggest.items.length === 0) {
      suggestEl.hidden = true;
      return;
    }
    closeQueueMenu();
    suggestEl.hidden = false;
    suggestHeaderEl.textContent = suggest.kind === "command" ? "Commands" : "Mention file or folder";
    suggestListEl.innerHTML = suggest.items.map(function (item, index) {
      const active = index === suggest.active ? " active" : "";
      const icon = suggest.kind === "command" ? "⌘" : (item.fsPath === "omp-chat://terminal" || item.path === "terminal" ? "💻" : (item.kind === "folder" ? "📁" : "📄"));
      const title = escapeHtml(item.label || item.path || item.id || "");
      const detail = escapeHtml(item.detail || item.path || "");
      return (
        '<button type="button" class="suggest-item' + active + '" data-index="' + index + '" role="option">' +
          '<span class="suggest-icon">' + icon + '</span>' +
          '<span class="suggest-text">' +
            '<span class="suggest-title">' + title + '</span>' +
            (detail && detail !== title ? '<span class="suggest-detail">' + detail + '</span>' : '') +
          '</span>' +
        '</button>'
      );
    }).join("");
    const activeEl = suggestListEl.querySelector(".suggest-item.active");
    if (activeEl && activeEl.scrollIntoView) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }

  function replaceTriggerRange(replacement) {
    const value = getComposerText();
    const start = suggest.start;
    const end = suggest.end;
    const next = value.slice(0, start) + replacement + value.slice(end);
    setComposerText(next);
    const caret = start + String(replacement || "").length;
    setComposerCaretOffset(caret);
    autosize();
  }

  function applySuggestItem(item, completeOnly) {
    if (!item) return;
    if (suggest.kind === "file") {
      if (item.fsPath === "omp-chat://terminal" || item.path === "terminal") {
        deleteComposerRange(suggest.start, suggest.end);
        closeSuggest();
        vscode.postMessage({ type: "attachTerminal" });
        autosize();
        inputEl.focus();
        return;
      }
      // Keep @mentions inline as chips in the composer (omp resolves @path from cwd).
      let mentionPath = String(item.path || item.fsPath || "").replace(/\\/g, "/");
      if (item.kind === "folder" && mentionPath && mentionPath.slice(-1) !== "/") {
        mentionPath += "/";
      }
      deleteComposerRange(suggest.start, suggest.end);
      if (mentionPath) {
        insertComposerMention(mentionPath, item.kind === "folder" ? "folder" : "file");
      }
      closeSuggest();
      autosize();
      inputEl.focus();
      return;
    }
    if (suggest.kind === "command") {
      clearPrediction();
      const tail = getComposerText().slice(suggest.end);
      if (completeOnly || item.input || item.subcommands?.length || tail) {
        replaceTriggerRange("/" + item.id + (/^\s/.test(tail) ? "" : " "));
        selectedCommand = item;
      } else {
        replaceTriggerRange("");
        vscode.postMessage({type:"runSlashCommand",command:item.id,source:item.source});
      }
      closeSuggest();
      inputEl.focus();
    }
  }

  function updateCommandSuggest(query) {
    const q = String(query || "").toLowerCase();
    const ranked = [[],[],[],[],[]];
    for (const cmd of state.commands) {
      const rankName = raw => {
        const name = raw.toLowerCase();
        return name === q ? 0 : name.startsWith(q) ? 2 : name.includes(q) ? 3 : 5;
      };
      let rank = q ? rankName(cmd.name) : 0;
      if (rank) for (const alias of cmd.aliases || []) rank = Math.min(rank, Math.max(1, rankName(alias)));
      if (rank === 5 && (cmd.description || "").toLowerCase().includes(q)) rank = 4;
      if (rank < 5) ranked[rank].push(cmd);
    }
    const items = ranked.flat().map(cmd => ({
        id:cmd.name, label:"/" + cmd.name, source:cmd.source, input:cmd.input, subcommands:cmd.subcommands,
        detail:[cmd.source, cmd.description, cmd.input?.hint, cmd.subcommands?.map(s=>s.usage || s.name).join(" · ")].filter(Boolean).join(" — "),
      }));
    suggest.items = items;
    suggest.active = 0;
    suggest.open = items.length > 0;
    renderSuggest();
  }

  function requestFileSuggest(query) {
    suggest.requestId += 1;
    const requestId = suggest.requestId;
    const origin = scope();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      if (isCurrent(origin)) vscode.postMessage({type:"searchFiles", query:query || "", requestId}, origin);
    }, 80);
  }

  function refreshSuggestFromInput() {
    const trigger = getTriggerAtCursor();
    if (!trigger) {
      closeSuggest();
      return;
    }
    if (suggest.kind !== trigger.kind) {
      suggest.items = [];
      suggest.active = 0;
    }
    suggest.kind = trigger.kind;
    suggest.start = trigger.start;
    suggest.end = trigger.end;
    suggest.query = trigger.query;
    if (trigger.kind === "command") {
      updateCommandSuggest(trigger.query);
      return;
    }
    suggest.open = true;
    requestFileSuggest(trigger.query);
    // Keep previous items visible while waiting; header updates immediately.
    if (suggestHeaderEl) suggestHeaderEl.textContent = "Mention file or folder";
    if (suggestEl) suggestEl.hidden = suggest.items.length === 0;
  }


  function getTranscriptMessages() { return state.messages; }

  function closeQueueMenu() {
    queueMenuOpen = false;
    if (queueMenuEl) queueMenuEl.hidden = true;
    if (queueToggleEl) queueToggleEl.setAttribute("aria-expanded", "false");
  }

  function openQueueMenu() {
    if (!queueMenuEl || !queueToggleEl) return;
    if (!state.queue.steering.length && !state.queue.followUp.length) {
      closeQueueMenu();
      return;
    }
    // Keep only one composer popover open at a time.
    if (suggestEl) suggestEl.hidden = true;
    if (typeof suggest !== "undefined") suggest.open = false;
    queueMenuOpen = true;
    queueMenuEl.hidden = false;
    queueToggleEl.setAttribute("aria-expanded", "true");
  }

  function toggleQueueMenu() {
    if (queueMenuOpen) closeQueueMenu();
    else openQueueMenu();
  }

  let renderedQueue, renderedQueueScope;
  function renderQueue() {
    const {steering,followUp,liveSteered} = state.queue;
    const count = steering.length + followUp.length;
    if (!queuePanelEl || !queueToggleEl || !queueToggleLabelEl || !queueListEl) return;
    if (renderedQueue === state.queue && isCurrent(renderedQueueScope)) return;
    renderedQueue = state.queue;
    renderedQueueScope = scope();

    if (!count) {
      queuePanelEl.hidden = true;
      closeQueueMenu();
      queueListEl.innerHTML = "";
      queueToggleLabelEl.textContent = "0 queued";
      return;
    }

    queuePanelEl.hidden = false;
    queueToggleLabelEl.textContent = `${count} queued`;
    queueToggleEl.title = `${steering.length} steering, ${followUp.length} follow-up`;
    const rows = [];
    for (const [queue,list] of [["steering",steering],["followUp",followUp]]) {
      const seen = new Set();
      list.forEach((text,index) => {
        const adopted = queue === "steering" && index < liveSteered;
        const actionable = !adopted && !seen.has(text);
        if (!adopted) seen.add(text);
        const actions = actionable ? [["recallQueued","Edit"],["removeQueued","Remove"],...(queue === "followUp" ? [["promoteQueued","Steer"]] : [])] : [];
        rows.push(`<div class="queue-item" data-queue="${queue}" data-index="${index}"><span class="queue-item-main">
          <span class="queue-item-title">${adopted ? "Adopted" : queue === "steering" ? "Steering" : "Follow-up"}</span>
          <span class="queue-item-preview">${escapeHtml(text.slice(0,240))}</span></span><span class="queue-item-actions">${
            actions.map(([action,label]) => `<button class="queue-item-btn" data-action="${action}">${label}</button>`).join("")
          }</span></div>`);
      });
    }
    queueListEl.innerHTML = rows.join("");

    if (queueMenuOpen) openQueueMenu();
    else closeQueueMenu();
  }

  function applyComposerPrefill(text) {
    setComposerText(text == null ? "" : String(text));
    reconcileComposerImageChips();
    autosize();
    inputEl.focus();
    setComposerCaretOffset(getComposerText().length);
  }

  function send(streamingBehavior) {
    if (state.status.state !== "ready" && state.status.state !== "busy") return;
    const text = getComposerText();
    if (text.trim() === "" && state.attachments.length === 0) return;
    stickToBottom = true;
    const selected = selectedCommand;
    const match = selected && text.match(/^\s*\/(\S+)(?:\s([\s\S]*))?$/);
    // Keep the source captured at selection. A removed command must fail
    // admission at the host, never silently become a model prompt.
    const submission = selected && match?.[1] === selected.id
      ? {type:"runSlashCommand",command:selected.id,source:selected.source,args:match[2]}
      : {type:"send",text};
    if (streamingBehavior) submission.streamingBehavior = streamingBehavior;
    vscode.postMessage(submission);
    selectedCommand = null;
    closeSuggest();
    clearPrediction();
    clearComposer();
    autosize();
  }

  function autosize() {
    syncComposerEmptyState();
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(Math.max(inputEl.scrollHeight, 44), 160) + "px";
  }

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        const result = String(reader.result || "");
        const idx = result.indexOf(",");
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      };
      reader.onerror = function () { reject(reader.error || new Error("Failed to read file")); };
      reader.readAsDataURL(file);
    });
  }

  function fileToText(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(reader.error || new Error("Failed to read file")); };
      reader.readAsText(file);
    });
  }

  async function handleFiles(fileList) {
    const origin = scope();
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const paths = files.map(function (f) { return f.path; }).filter(Boolean);
    if (paths.length) {
      vscode.postMessage({ type: "attachPaths", paths: paths });
      return;
    }

    for (const file of files) {
      if (file.type && file.type.indexOf("image/") === 0) {
        const base64 = await fileToBase64(file);
        if (!isCurrent(origin)) return;
        const clientId = "drop-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
        const previewDataUrl = "data:" + (file.type || "image/png") + ";base64," + base64;
        insertComposerImageChip({
          clientId: clientId,
          kind: "image",
          label: file.name || "Image",
          previewDataUrl: previewDataUrl,
        });
        autosize();
        vscode.postMessage({
          type: "attachImage",
          name: file.name || ("image-" + Date.now() + ".png"),
          mimeType: file.type || "image/png",
          base64: base64,
          clientId: clientId,
        });
        continue;
      }
      const content = await fileToText(file);
      if (!isCurrent(origin)) return;
      vscode.postMessage({
        type: "attachTextFile",
        name: file.name || "dropped.txt",
        content: content,
      });
    }
  }


  if (queueToggleEl) {
    queueToggleEl.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      toggleQueueMenu();
    });
  }
  if (queuePanelEl) {
    queuePanelEl.addEventListener("click", function (e) {
      const closeBtn = e.target.closest('[data-action="close-queue-menu"]');
      if (closeBtn) {
        e.preventDefault();
        closeQueueMenu();
        return;
      }
      const action = e.target.closest("button[data-action]")?.dataset.action;
      const item = e.target.closest("[data-queue][data-index]");
      if (!item || !["removeQueued","promoteQueued","recallQueued"].includes(action)) return;
      if (renderedQueue !== state.queue || !isCurrent(renderedQueueScope)) return;
      const queue = item.dataset.queue;
      const index = Number(item.dataset.index);
      const text = state.queue[queue]?.[index];
      if (typeof text === "string") vscode.postMessage({type:action,queue,index,text});
    });
  }
  document.addEventListener("mousedown", function (e) {
    if (queueMenuOpen && queuePanelEl && !queuePanelEl.contains(e.target)) {
      closeQueueMenu();
    }
    if (approvalPopover && !approvalPopover.hidden && !approvalPopover.contains(e.target) && approvalBtn && !approvalBtn.contains(e.target)) {
      approvalPopover.hidden = true;
    }
    if (togglesPopover && !togglesPopover.hidden && !togglesPopover.contains(e.target) && togglesBtn && !togglesBtn.contains(e.target)) {
      togglesPopover.hidden = true;
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (queueMenuOpen) closeQueueMenu();
      if (approvalPopover && !approvalPopover.hidden) approvalPopover.hidden = true;
      if (togglesPopover && !togglesPopover.hidden) togglesPopover.hidden = true;
    }
  });

  if (messagesEl) {
    messagesEl.addEventListener("scroll", function () {
      stickToBottom = isNearBottom(messagesEl, 80);
    }, { passive: true });
  }
  if (sendBtn) {
    sendBtn.addEventListener("click", function (e) {
      const busy = state.status && state.status.state === "busy";
      const hasText = getComposerText().trim().length > 0 || (state.attachments && state.attachments.length > 0);
      if (busy && !hasText) {
        vscode.postMessage({ type: "stop" });
        return;
      }
      send(busy && e.shiftKey ? "steer" : undefined);
    });
  }
  if (newChatBtn) newChatBtn.addEventListener("click", function () { vscode.postMessage({ type: "newChat" }); });
  if (historyBtn) historyBtn.addEventListener("click", function () { vscode.postMessage({ type: "history" }); });
  if (moreBtn) moreBtn.addEventListener("click", function () { vscode.postMessage({ type: "moreMenu" }); });
  if (togglesBtn) {
    togglesBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleTogglesPopover();
    });
  }
  attachBtn.addEventListener("click", function () { vscode.postMessage({ type: "attachMenu" }); });
  if (attachFilesBtn) attachFilesBtn.addEventListener("click", function () { vscode.postMessage({ type: "attachFiles" }); });
  if (attachFolderBtn) attachFolderBtn.addEventListener("click", function () { vscode.postMessage({ type: "attachFolder" }); });
  modelBtn.addEventListener("click", function () { vscode.postMessage({ type: "pickModel" }); });
  if (thinkingBtn) {
    thinkingBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (state.reasoningSupported !== false) vscode.postMessage({type:"pickThinkingLevel"});
    });
  }
  if (approvalBtn) {
    approvalBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleApprovalPopover();
    });
  }
  if (usageBtn) usageBtn.addEventListener("click", function () { vscode.postMessage({ type: "showUsage" }); });

  function closeAllPopovers() {
    if (approvalPopover) approvalPopover.hidden = true;
    if (togglesPopover) togglesPopover.hidden = true;
  }

  function renderApprovalPopover() {
    if (!approvalPopover) return;
    const current = state.approvalMode;
    let html = '<div class="dropdown-header">Approval Mode</div>';
    for (const [id,label] of Object.entries(approvalNames)) {
      html += `<button type="button" class="dropdown-item${id===current ? " active" : ""}" data-approval="${id}">
        <span class="dropdown-check">${id===current ? "✓" : ""}</span>${label}</button>`;
    }
    approvalPopover.innerHTML = html;
  }

  function toggleApprovalPopover() {
    if (!approvalPopover) return;
    const willOpen = approvalPopover.hidden;
    closeAllPopovers();
    if (willOpen) {
      renderApprovalPopover();
      approvalPopover.hidden = false;
    }
  }

  if (approvalPopover) {
    approvalPopover.addEventListener("click", function (e) {
      const btn = e.target.closest("[data-approval]");
      if (!btn) return;
      const mode = btn.dataset.approval;
      closeAllPopovers();
      vscode.postMessage({ type: "setApprovalMode", mode: mode });
    });
  }
  function renderTogglesPopover() {
    if (!togglesPopover) return;
    const advOn = Boolean(state.advisorEnabled);
    const thkOn = state.showThinking !== false;
    const termOn = state.showTerminal !== false;

    let html = '<div class="dropdown-header">Agent Runtime</div>';

    // Row 1: Advisor Review Mode
    html += '<button type="button" class="dropdown-item" data-action="toggle-advisor">';
    html += '<div class="dropdown-item-left">';
    html += '<span class="dropdown-check">' + (advOn ? '✓' : '') + '</span>';
    html += '<span class="dropdown-item-label">Advisor Review Mode</span>';
    html += '</div>';
    html += '<span class="dropdown-badge' + (advOn ? ' on' : '') + '">' + (advOn ? 'ON' : 'OFF') + '</span>';
    html += '</button>';

    html += '<div class="dropdown-header">Display Blocks</div>';

    // Row 2: Display Thinking
    html += '<button type="button" class="dropdown-item" data-action="toggle-thinking-vis">';
    html += '<div class="dropdown-item-left">';
    html += '<span class="dropdown-check">' + (thkOn ? '✓' : '') + '</span>';
    html += '<span class="dropdown-item-label">Display Thinking</span>';
    html += '</div>';
    html += '<span class="dropdown-badge' + (thkOn ? ' on' : '') + '">' + (thkOn ? 'SHOW' : 'HIDE') + '</span>';
    html += '</button>';

    // Row 3: Display Terminal Runs
    html += '<button type="button" class="dropdown-item" data-action="toggle-terminal-vis">';
    html += '<div class="dropdown-item-left">';
    html += '<span class="dropdown-check">' + (termOn ? '✓' : '') + '</span>';
    html += '<span class="dropdown-item-label">Display Terminal Runs</span>';
    html += '</div>';
    html += '<span class="dropdown-badge' + (termOn ? ' on' : '') + '">' + (termOn ? 'SHOW' : 'HIDE') + '</span>';
    html += '</button>';

    // Row 4: Display Tool Activity
    const toolsOn = state.showTools !== false;
    html += '<button type="button" class="dropdown-item" data-action="toggle-tools-vis">';
    html += '<div class="dropdown-item-left">';
    html += '<span class="dropdown-check">' + (toolsOn ? '✓' : '') + '</span>';
    html += '<span class="dropdown-item-label">Display Tool Activity</span>';
    html += '</div>';
    html += '<span class="dropdown-badge' + (toolsOn ? ' on' : '') + '">' + (toolsOn ? 'SHOW' : 'HIDE') + '</span>';
    html += '</button>';

    html += '<div class="dropdown-header">Actions</div>';

    // Row 5: Expand / Collapse All
    html += '<button type="button" class="dropdown-item" data-action="toggle-expand-all">';
    html += '<div class="dropdown-item-left">';
    html += '<span class="dropdown-check">⤢</span>';
    html += '<span class="dropdown-item-label">Expand / Collapse All</span>';
    html += '</div>';
    html += '</button>';

    togglesPopover.innerHTML = html;
  }

  function toggleTogglesPopover() {
    if (!togglesPopover) return;
    const willOpen = togglesPopover.hidden;
    closeAllPopovers();
    if (willOpen) {
      renderTogglesPopover();
      togglesPopover.hidden = false;
    }
  }


  if (togglesPopover) {
    togglesPopover.addEventListener("click", function (e) {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.getAttribute("data-action");
      if (action === "toggle-advisor") {
        vscode.postMessage({ type: "toggleAdvisor" });
        return;
      }
      if (action === "toggle-thinking-vis") {
        vscode.postMessage({ type: "toggleThinkingVisibility" });
        return;
      }
      if (action === "toggle-tools-vis") {
        vscode.postMessage({ type: "toggleToolsVisibility" });
        return;
      }
      if (action === "toggle-terminal-vis") {
        vscode.postMessage({ type: "toggleTerminalVisibility" });
        return;
      }
      if (action === "toggle-expand-all") {
        toggleAllCollapses();
        return;
      }
    });
  }

  inputEl.addEventListener("keydown", function (e) {
    if (prediction && (e.key === "Tab" || e.key === "Escape") && answerPrediction(e.key === "Tab")) {
      e.preventDefault(); return;
    }
    if (suggest.open && suggest.items.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        suggest.active = (suggest.active + 1) % suggest.items.length;
        renderSuggest();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        suggest.active = (suggest.active - 1 + suggest.items.length) % suggest.items.length;
        renderSuggest();
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applySuggestItem(suggest.items[suggest.active], e.key === "Tab");
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeSuggest();
        return;
      }
    }
    if (e.key === "Enter" && e.shiftKey === false) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      if (!document.execCommand("insertLineBreak")) {
        insertComposerNodesAtCaret([document.createElement("br")]);
      }
      autosize();
      syncComposerEmptyState();
    }
  });
  inputEl.addEventListener("input", function () {
    if (selectedCommand && getComposerText().match(/^\s*\/(\S+)/)?.[1] !== selectedCommand.id) selectedCommand = null;
    // If an image chip was deleted with backspace, drop the attachment too.
    const alive = {};
    Array.prototype.slice.call(inputEl.querySelectorAll(".image-chip[data-attachment-id]")).forEach(function (chip) {
      alive[chip.getAttribute("data-attachment-id")] = true;
    });
    const removed = (state.attachments || []).filter(function (a) {
      return a && a.kind === "image" && a.id && !alive[a.id];
    });
    if (removed.length) {
      state.attachments = (state.attachments || []).filter(function (a) {
        return !(a && a.kind === "image" && a.id && !alive[a.id]);
      });
      removed.forEach(function (a) {
        vscode.postMessage({ type: "removeAttachment", id: a.id });
      });
    }
    syncComposerEmptyState();
    autosize();
    refreshSuggestFromInput();
    schedulePrediction();
  });
  inputEl.addEventListener("click", function (e) {
    const removeBtn = e.target.closest('[data-action="remove-composer-image"]');
    if (removeBtn && inputEl.contains(removeBtn)) {
      e.preventDefault();
      e.stopPropagation();
      removeComposerImageChip(removeBtn.closest(".image-chip"));
      return;
    }
    const imageChip = e.target.closest(".image-chip");
    if (imageChip && inputEl.contains(imageChip)) {
      const path = imageChip.getAttribute("data-path") || "";
      const srcEl = imageChip.querySelector(".composer-image-thumb");
      const src = srcEl ? srcEl.getAttribute("src") : "";
      if (src || path) {
        openImagePreview(src || "", path, imageChip.getAttribute("title") || "Image");
        return;
      }
    }
    refreshSuggestFromInput();
    schedulePrediction();
  });
  inputEl.addEventListener("keyup", function (e) {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
      refreshSuggestFromInput();
      schedulePrediction();
    }
  });

  inputEl.addEventListener("paste", async function (e) {
    const origin = scope();
    const items = e.clipboardData && e.clipboardData.items;
    if (items == null || items.length === 0) return;
    const imageItems = Array.from(items).filter(function (item) {
      return item.type && item.type.indexOf("image/") === 0;
    });
    if (imageItems.length) {
      e.preventDefault();
      for (const item of imageItems) {
        const file = item.getAsFile();
        if (file == null) continue;
        const base64 = await fileToBase64(file);
        if (!isCurrent(origin)) return;
        const clientId = "paste-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
        const previewDataUrl = "data:" + (file.type || "image/png") + ";base64," + base64;
        insertComposerImageChip({
          clientId: clientId,
          kind: "image",
          label: "Pasted image",
          previewDataUrl: previewDataUrl,
        });
        autosize();
        vscode.postMessage({
          type: "attachImage",
          name: "paste-" + Date.now() + ".png",
          mimeType: file.type || "image/png",
          base64: base64,
          clientId: clientId,
        });
      }
      return;
    }
    const plain = e.clipboardData.getData("text/plain");
    if (plain == null) return;
    e.preventDefault();
    const parts = String(plain).replace(/\r\n/g, "\n").split("\n");
    const nodes = [];
    parts.forEach(function (part, idx) {
      if (idx > 0) nodes.push(document.createElement("br"));
      if (part) nodes.push(document.createTextNode(part));
    });
    if (!nodes.length) nodes.push(document.createTextNode(""));
    insertComposerNodesAtCaret(nodes);
    syncComposerEmptyState();
    autosize();
    refreshSuggestFromInput();
    schedulePrediction();
  });

  emptyEl.addEventListener("click", function (e) {
    const btn = e.target.closest(".chip");
    if (btn == null) return;
    setComposerText(btn.getAttribute("data-prompt") || "");
    autosize();
    inputEl.focus();
    setComposerCaretOffset(getComposerText().length);
  });

  function openFileFromEvent(e) {
    const fileBtn = e.target.closest("button[data-action='open-file']");
    if (!fileBtn || !messagesEl.contains(fileBtn)) return false;
    e.preventDefault();
    e.stopPropagation();
    const filePath = fileBtn.getAttribute("data-path") || "";
    if (!filePath) return true;
    const lineAttr = fileBtn.getAttribute("data-line");
    const endAttr = fileBtn.getAttribute("data-end-line");
    const msg = { type: "openFile", path: filePath };
    if (lineAttr && /^\d+$/.test(lineAttr)) msg.line = parseInt(lineAttr, 10);
    if (endAttr && /^\d+$/.test(endAttr)) msg.endLine = parseInt(endAttr, 10);
    vscode.postMessage(msg);
    return true;
  }

  messagesEl.addEventListener("click", function (e) {
    if (openFileFromEvent(e)) return;
  }, true);

  messagesEl.addEventListener("click", function (e) {
    if (handleImagePreviewClick(e)) return;
    if (openFileFromEvent(e)) return;

    const link = e.target.closest("a[data-href], a[href]");
    if (link && messagesEl.contains(link)) {
      const href = link.getAttribute("data-href") || link.getAttribute("href") || "";
      if (href) {
        e.preventDefault();
        vscode.postMessage({ type: "openExternal", url: href });
        return;
      }
    }

    const btn = e.target.closest("button[data-action]");
    if (btn == null) return;
    const action = btn.getAttribute("data-action");
    const id = btn.closest("article")?.dataset.id;
    if (action === "open-tool-result") {
      vscode.postMessage({type:"openToolResult", id, toolId:btn.closest("[data-tool-id]").dataset.toolId}); return;
    }
    if (action === "open-message") { vscode.postMessage({type:"openMessage", id}); return; }
    if (action === "message-page") {
      const endIndex = Number(btn.dataset.end);
      if (endIndex === liveMessages.get(id)?.partCount) { pages.delete(id); requestedPages.delete(id); dirty.add(id); schedule(); }
      else { requestedPages.set(id,endIndex); vscode.postMessage({type:"messagePage",id,endIndex}); }
      return;
    }
    const codeRoot = btn.closest(".md-code");
    const pre = (codeRoot && codeRoot.querySelector(".md-pre")) ||
      (btn.parentElement && btn.parentElement.previousElementSibling);
    const encoded = pre && pre.getAttribute && pre.getAttribute("data-code");
    const text = safeDecode(encoded);
    if (action === "copy-code" && text) vscode.postMessage({ type: "copy", text: text });
    if (action === "insert-code" && text) vscode.postMessage({ type: "insert", text: text });
  });


  let imagePreviewPath = "";

  function closeImagePreview() {
    imagePreviewPath = "";
    if (imagePreviewImg) {
      imagePreviewImg.removeAttribute("src");
      imagePreviewImg.alt = "Preview";
    }
    if (imagePreviewEl) {
      imagePreviewEl.hidden = true;
      const openBtn = imagePreviewEl.querySelector('[data-action="open-image-file"]');
      if (openBtn) openBtn.hidden = true;
    }
  }

  function openImagePreview(src, path, alt) {
    const filePath = String(path || "").trim();
    const dataUrl = String(src || "").trim();
    if (!dataUrl && filePath) {
      vscode.postMessage({ type: "openFile", path: filePath });
      return;
    }
    if (!dataUrl || !imagePreviewEl || !imagePreviewImg) return;
    imagePreviewPath = filePath;
    imagePreviewImg.src = dataUrl;
    imagePreviewImg.alt = alt || "Preview";
    const openBtn = imagePreviewEl.querySelector('[data-action="open-image-file"]');
    if (openBtn) openBtn.hidden = !filePath;
    imagePreviewEl.hidden = false;
  }

  function handleImagePreviewClick(e) {
    const closeBtn = e.target.closest('[data-action="close-image-preview"]');
    if (closeBtn) {
      e.preventDefault();
      closeImagePreview();
      return true;
    }
    const openBtn = e.target.closest('[data-action="open-image-file"]');
    if (openBtn) {
      e.preventDefault();
      if (imagePreviewPath) {
        vscode.postMessage({ type: "openFile", path: imagePreviewPath });
      }
      return true;
    }
    const previewBtn = e.target.closest('[data-action="preview-image"]');
    if (!previewBtn) return false;
    e.preventDefault();
    e.stopPropagation();
    openImagePreview(
      previewBtn.getAttribute("data-src") || "",
      previewBtn.getAttribute("data-path") || "",
      (previewBtn.querySelector("img") && previewBtn.querySelector("img").alt) || "Preview"
    );
    return true;
  }

  if (attachmentsEl) {
    attachmentsEl.addEventListener("click", function (e) {
      if (handleImagePreviewClick(e)) return;
      const btn = e.target.closest("button[data-action='remove-att']");
      if (btn == null) return;
      const id = btn.parentElement && btn.parentElement.getAttribute("data-id");
      if (id) vscode.postMessage({ type: "removeAttachment", id: id });
    });
  }

  if (imagePreviewEl) {
    imagePreviewEl.addEventListener("click", function (e) {
      handleImagePreviewClick(e);
    });
  }

  window.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && imagePreviewEl && !imagePreviewEl.hidden) {
      closeImagePreview();
    }
  });

  if (suggestListEl) {
    suggestListEl.addEventListener("mousedown", function (e) {
      // Prevent textarea blur before click applies.
      e.preventDefault();
    });
    suggestListEl.addEventListener("click", function (e) {
      const btn = e.target.closest(".suggest-item");
      if (btn == null) return;
      const index = Number(btn.getAttribute("data-index"));
      if (!Number.isNaN(index) && suggest.items[index]) {
        applySuggestItem(suggest.items[index]);
      }
    });
  }


  function setDropVisible(show) {
    if (dropOverlay == null) return;
    dropOverlay.hidden = show === false;
  }

  ["dragenter", "dragover"].forEach(function (evt) {
    window.addEventListener(evt, function (e) {
      e.preventDefault();
      dragDepth += 1;
      setDropVisible(true);
    });
  });
  window.addEventListener("dragleave", function (e) {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDropVisible(false);
  });
  window.addEventListener("drop", async function (e) {
    e.preventDefault();
    dragDepth = 0;
    setDropVisible(false);
    if (e.dataTransfer && e.dataTransfer.files) {
      await handleFiles(e.dataTransfer.files);
    }
  });


  if (tabsEl) {
    // Vertical wheel / trackpad gestures scroll the tab strip horizontally.
    tabsEl.addEventListener(
      "wheel",
      function (e) {
        if (tabsEl.scrollWidth <= tabsEl.clientWidth) return;
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        e.preventDefault();
        tabsEl.scrollLeft += e.deltaY;
      },
      { passive: false },
    );
    // Switch on pointerdown so streaming re-renders cannot swallow the click.
    tabsEl.addEventListener("pointerdown", function (e) {
      var tabEl = e.target.closest(".tab");
      if (!tabEl || !tabsEl.contains(tabEl)) return;

      // Middle-click closes the tab/session (browser/VS Code tab behavior).
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        var closeId = tabEl.getAttribute("data-tab-id");
        if (closeId) {
          vscode.postMessage({ type: "closeTab", id: closeId });
        }
        return;
      }

      if (e.button != null && e.button !== 0) return;
      // Close is handled on click to avoid the mouseup falling through onto the next tab.
      if (e.target.closest("[data-action='close-tab']")) return;
      var id = tabEl.getAttribute("data-tab-id");
      if (!id || id === state.activeTabId) return;
      e.preventDefault();
      vscode.postMessage({ type: "switchTab", id: id });
    });

    // Prevent the browser autoscroll/paste gesture after middle-click close.
    tabsEl.addEventListener("auxclick", function (e) {
      if (e.button !== 1) return;
      if (!e.target.closest(".tab")) return;
      e.preventDefault();
      e.stopPropagation();
    });

    tabsEl.addEventListener("click", function (e) {
      var closeBtn = e.target.closest("[data-action='close-tab']");
      if (!closeBtn) return;
      var tabEl = e.target.closest(".tab");
      if (!tabEl || !tabsEl.contains(tabEl)) return;
      e.preventDefault();
      e.stopPropagation();
      vscode.postMessage({ type: "closeTab", id: tabEl.getAttribute("data-tab-id") });
    });

    // Right-click a tab to view/export the full session transcript.
    tabsEl.addEventListener("contextmenu", function (e) {
      var tabEl = e.target.closest(".tab");
      if (!tabEl || !tabsEl.contains(tabEl)) return;
      e.preventDefault();
      e.stopPropagation();
      var id = tabEl.getAttribute("data-tab-id");
      if (!id) return;
      vscode.postMessage({ type: "tabContextMenu", id: id });
    });

    tabsEl.addEventListener("keydown", function (e) {
      var tabEl = e.target.closest(".tab");
      if (!tabEl || !tabsEl.contains(tabEl)) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      var id = tabEl.getAttribute("data-tab-id");
      if (!id || id === state.activeTabId) return;
      vscode.postMessage({ type: "switchTab", id: id });
    });
  }


  inputEl.addEventListener("blur", clearPrediction);
  document.addEventListener("selectionchange", () => {
    if (prediction && !predictionMatches(prediction)) clearPrediction();
  });
  // Announce the native action, not its continuously changing elapsed time.
  activeStatusTimeEl?.setAttribute("aria-hidden", "true");
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      cancelAnimationFrame(frameId); frameId = 0; clearPrediction();
      clearInterval(thinkingTimer); thinkingTimer = null;
      clearInterval(turnProgressTimer); turnProgressTimer = null;
    } else schedule();
  });

  function trimWindow() {
    let count = 0;
    for (let i = state.messages.length-1; i >= 0; --i) {
      const row = state.messages[i];
      if (!row.streaming && ++count > 80) {
        state.historyTruncated = true;
        liveMessages.delete(row.id); pages.delete(row.id); requestedPages.delete(row.id); state.messages.splice(i,1);
      }
    }
  }
  function bindRows(rows) {
    dirty.clear(); dirtyParts.clear(); liveMessages.clear();
    state.messages = rows.slice();
    trimWindow();
    for (const row of state.messages) { liveMessages.set(row.id,row); dirty.add(row.id); }
    windowDirty = true;
  }
  function revalidatePartPage(id) {
    const page = pages.get(id);
    requestedPages.delete(id);
    if (!page) return;
    const row = liveMessages.get(id);
    const endIndex = (page.partOffset || 0) + page.parts.length;
    if (!row || endIndex >= (row.partCount ?? row.parts.length)) {
      pages.delete(id);
      return;
    }
    requestedPages.set(id,endIndex);
    vscode.postMessage({type:"messagePage",id,endIndex});
  }
  function updateMessage(row, authoritative) {
    const previous = liveMessages.get(row.id);
    if (previous) state.messages[state.messages.indexOf(previous)] = row;
    else state.messages.push(row);
    liveMessages.set(row.id,row); dirty.add(row.id);
    if (authoritative) revalidatePartPage(row.id);
    trimWindow(); windowDirty = true; schedule();
  }
  function updatePart(msg) {
    const live = liveMessages.get(msg.id);
    if (!live || !Number.isSafeInteger(msg.index) || msg.index < 0) return;
    const page = pages.get(msg.id);
    for (const row of page ? [live,page] : [live]) {
      const from = row.partOffset || 0;
      const iOnPage = msg.index - from;
      if (iOnPage < 0 || (row === page && iOnPage >= row.parts.length)) continue;
      const offset = Math.max(from,msg.index-47);
      if (offset !== from) { row.parts = row.parts.slice(offset-from); row.partOffset = offset; }
      const i = msg.index-offset;
      const part = row.parts[i];
      if (msg.type === "toolUpdate") row.parts[i] = msg.tool;
      else {
        if (part?.textTruncated) continue;
        const text = part?.kind === msg.kind ? part.text : "";
        const space = Math.max(0,16_384-text.length);
        row.parts[i] = {...part, kind:msg.kind, text:text+msg.delta.slice(0,space), textTruncated:msg.delta.length>space};
      }
      row.partCount = Math.max(row.partCount || 0,msg.index+1);
      if (page && row !== page) continue;
      if (!part || offset !== from || row.role === "system" || part.kind !== row.parts[i].kind) dirty.add(row.id);
      else {
        let indices = dirtyParts.get(row.id);
        if (!indices) dirtyParts.set(row.id,indices = new Set());
        indices.add(msg.index);
      }
    }
    if (page) page.partCount = live.partCount;
    schedule();
  }
  function placeExtensionStatus(el, items, position) {
    if (!el && !items?.length) return;
    if (!el) {
      el = document.createElement("div"); el.className = "extension-status";
      inputEl.insertAdjacentElement(position,el);
    }
    el.textContent = (items || []).join("\n");
    el.hidden = !items?.length;
    return el;
  }
  function setExtensionStatus(items, below) {
    extensionStatusEl = placeExtensionStatus(extensionStatusEl, items, "beforebegin");
    extensionStatusBelowEl = placeExtensionStatus(extensionStatusBelowEl, below, "afterend");
  }

  window.addEventListener("message", function (event) {
    const msg = event.data;
    if (msg == null || msg.type == null) return;
    if (msg.type === "voice") { voice?.receive(msg); return; }
    if (msg.type === "composerPrefill") {
      if (typeof msg.tabId !== "string" || !Number.isInteger(msg.generation) || msg.generation < Math.max(
        generations.get(msg.tabId) ?? -1, drafts.get(msg.tabId)?.generation ?? -1)) return;
      const saved = drafts.get(msg.tabId);
      const current = isCurrent(msg);
      const sameDraft = saved?.generation === msg.generation ? saved : null;
      const old = current ? getComposerText() : sameDraft?.text || "";
      const text = msg.append && old ? old + (/\s$/.test(old) || /^\s/.test(msg.text) ? "" : " ") + msg.text : msg.text;
      const priorCommand = current ? selectedCommand : sameDraft?.command;
      const command = msg.append && priorCommand && text.match(/^\s*\/(\S+)/)?.[1] === priorCommand.id ? priorCommand : null;
      saveDraft(msg.tabId,msg.generation,text,command);
      if (current) { clearPrediction(); closeSuggest(); selectedCommand = command; applyComposerPrefill(text); }
      return;
    }
    if (msg.type !== "ready" && !isCurrent(msg)) return;
    if (msg.type === "ready") {
      const nextTabId = msg.activeTabId || msg.tabId || "";
      const generation = msg.generation;
      if (typeof generation !== "number" || generation < (generations.get(nextTabId) ?? -1)) return;
      const changed = nextTabId !== state.activeTabId || generation !== state.generation;
      if (changed) {
        if (state.activeTabId && (drafts.get(state.activeTabId)?.generation ?? -1) <= state.generation)
          saveDraft(state.activeTabId,state.generation,getComposerText(),selectedCommand);
        stickToBottom = true; activeTurnStartMs = 0; pages.clear(); requestedPages.clear(); thinkingClock.clear();
        clearTimeout(searchTimer); closeSuggest(); clearPrediction(); closeQueueMenu(); closeAllPopovers(); closeImagePreview();
        for (const el of mounted.values()) el.remove();
        mounted.clear(); noticeEl?.remove(); noticeEl = undefined;
      }
      generations.set(nextTabId,generation);
      state = {
        status: msg.status,
        messages: [], generation, wordPrediction:msg.wordPrediction === true, commands:msg.commands || [],
        historyTruncated:msg.historyTruncated === true,
        queue:msg.queue || {steering:[],followUp:[],liveSteered:0},
        attachments: msg.attachments || [],
        showThinking: msg.showThinking !== false,
        showTools: msg.showTools !== false,
        showTerminal: msg.showTerminal !== false,
        model: msg.model || "Model",
        thinkingLevel: msg.thinkingLevel || "auto",
        reasoningSupported: msg.reasoningSupported !== false,
        advisorEnabled: Boolean(msg.advisorEnabled),
        approvalMode: msg.approvalMode,
        mode: msg.mode || "Agent",
        tabs: msg.tabs || [],
        activeTabId: nextTabId,
        uiQuestion: msg.uiQuestion !== undefined ? msg.uiQuestion : null,
        contextUsage: msg.contextUsage || null,
        displayName: msg.displayName || "",
      };
      bindRows(msg.messages || []);
      // A retained older part window may have changed while the host suppressed
      // transcript posts. Revalidate just the page the reader is actually on.
      requestedPages.clear();
      for (const id of pages.keys()) revalidatePartPage(id);
      if (changed) {
        const draft = drafts.get(nextTabId);
        setComposerText(draft?.generation === generation ? draft.text : "");
        selectedCommand = draft?.generation === generation ? draft.command : null;
        autosize();
      }
      if (!state.wordPrediction) clearPrediction();
      reconcileComposerImageChips();
      setExtensionStatus(msg.extensionStatus,msg.extensionStatusBelow);
      voice?.bind(nextTabId,generation);
      if (suggest.kind === "command") updateCommandSuggest(suggest.query);
      render();
      return;
    }
    if (msg.type === "status") {
      state.status = msg.status;
      render();
      return;
    }
    if (msg.type === "messageStart" || msg.type === "messageEnd") { updateMessage(msg.message,msg.type === "messageEnd"); return; }
    if (msg.type === "partDelta" || msg.type === "toolUpdate") { updatePart(msg); return; }
    if (msg.type === "toolImage") {
      if (typeof msg.src === "string" && /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i.test(msg.src)) {
        openImagePreview(msg.src,"",msg.alt);
      }
      return;
    }
    if (msg.type === "messagePage") {
      const row = msg.message;
      if (liveMessages.has(row.id) && requestedPages.get(row.id) === (row.partOffset || 0) + row.parts.length) {
        pages.set(row.id,row); requestedPages.delete(row.id); dirty.add(row.id); windowDirty = true; schedule();
      }
      return;
    }
    if (msg.type === "commands") {
      state.commands = msg.commands; if (suggest.kind === "command") updateCommandSuggest(suggest.query); return;
    }
    if (msg.type === "queue") { state.queue = msg.queue; renderQueue(); return; }
    if (msg.type === "prediction") {
      if (state.wordPrediction && msg.suggestion && !suggest.open && predictionMatches(msg)) {
        if (!predictionHint) {
          predictionHint = document.createElement("div"); predictionHint.className = "prediction-hint"; predictionHint.setAttribute("role","status");
          inputEl.after(predictionHint);
        }
        prediction = msg;
        predictionHint.textContent = "Tab: " + msg.suggestion + " · Esc to dismiss"; predictionHint.hidden = false;
      }
      return;
    }
    if (msg.type === "extensionStatus") { setExtensionStatus(msg.items,msg.below); return; }
    if (msg.type === "notice" || msg.type === "error") {
      if (!noticeEl) {
        noticeEl = document.createElement("div"); noticeEl.className="composer-notice"; noticeEl.setAttribute("role","status");
        inputEl.parentNode.insertBefore(noticeEl,inputEl);
      }
      noticeEl.dataset.severity=msg.severity || "error"; noticeEl.textContent=msg.text ?? msg.message; return;
    }
    if (msg.type === "attachments") {
      state.attachments = msg.attachments || [];
      reconcileComposerImageChips();
      render();
      return;
    }
    if (msg.type === "inlineImage") {
      const attachment = Object.assign({}, msg.attachment || {});
      if (msg.clientId) attachment.clientId = msg.clientId;
      if (attachment.id) {
        const without = (state.attachments || []).filter(function (a) {
          if (attachment.id && a.id === attachment.id) return false;
          if (attachment.fsPath && a.fsPath && a.fsPath === attachment.fsPath) return false;
          return true;
        });
        state.attachments = without.concat([attachment]);
      }
      insertComposerImageChip(attachment);
      renderAttachments();
      autosize();
      return;
    }
    if (msg.type === "toggleCollapseAll") {
      toggleAllCollapses(msg.expand);
      return;
    }
    if (msg.type === "config") {
      if (["showThinking","showTools","showTerminal"].some(k=>msg[k]!=null && state[k]!==msg[k])) {
        for (const id of liveMessages.keys()) dirty.add(id);
        windowDirty = true;
      }
      if (msg.wordPrediction != null) { state.wordPrediction = msg.wordPrediction; if (!msg.wordPrediction) clearPrediction(); }
      if ("contextUsage" in msg) state.contextUsage = msg.contextUsage;
      if (msg.showThinking != null) state.showThinking = msg.showThinking !== false;
      if (msg.model != null) state.model = msg.model;
      if (msg.displayName != null) state.displayName = msg.displayName;
      if (msg.showTools != null) state.showTools = msg.showTools !== false;
      if (msg.showTerminal != null) state.showTerminal = msg.showTerminal !== false;
      if (msg.thinkingLevel != null) state.thinkingLevel = msg.thinkingLevel;
      if (msg.reasoningSupported != null) state.reasoningSupported = msg.reasoningSupported !== false;
      if (msg.advisorEnabled != null) state.advisorEnabled = Boolean(msg.advisorEnabled);
      if ("approvalMode" in msg) state.approvalMode = msg.approvalMode;
      if (msg.mode != null) state.mode = msg.mode;
      if (msg.tabs) state.tabs = msg.tabs;
      if (msg.uiQuestion !== undefined) state.uiQuestion = msg.uiQuestion;
      render();
      return;
    }
    if (msg.type === "uiQuestion") {
      state.uiQuestion = msg.question || null;
      render();
      return;
    }
    if (msg.type === "tabs") {
      state.tabs = msg.tabs || [];
      const available = new Set(state.tabs.map(t => t.id));
      for (const key of drafts.keys()) if (!available.has(key)) drafts.delete(key);
      for (const key of generations.keys()) if (!available.has(key)) generations.delete(key);
      renderTabs();
      return;
    }
    if (msg.type === "contextUsage") {
      state.contextUsage = msg.contextUsage;
      if (msg.model != null) state.model = msg.model;
      updateChrome();
      return;
    }
    if (msg.type === "fileResults") {
      if (msg.requestId !== suggest.requestId || suggest.kind !== "file") return;
      suggest.items = (msg.files || []).map(function (f) {
        return {
          path: f.path,
          fsPath: f.fsPath,
          kind: f.kind || "file",
          label: f.label || basename(f.path),
          detail: f.detail || f.path,
        };
      });
      suggest.active = 0;
      suggest.open = suggest.items.length > 0;
      renderSuggest();
      return;
    }
  });

  syncComposerEmptyState();
  autosize();
  vscode.postMessage({ type: "ready" });
  render();
})();
