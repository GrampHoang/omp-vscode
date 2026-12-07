# OMP Chat Extend for VS Code

A sidebar for [Oh My Pi](https://github.com/can1357/oh-my-pi), not a second agent. The extension starts the configured `omp` in the extension host workspace. OMP owns the model, tools, prompts, permissions, queues, sessions, plugins and billing. Reference release: [v19.4.8](https://github.com/can1357/oh-my-pi/releases/tag/v19.4.8). The extension does not install or update OMP in the background.

## Start

1. Install OMP on the machine running the VS Code extension host (also applies to WSL/Remote). Configure a model and credentials in OMP as usual. OMP must have a selectable model even for a read-only RPC session.
2. Open a trusted workspace in VS Code 1.90 or later. Choose **OMP Extend** in the Activity Bar or run **OMP Extend: Open Chat**. Set `ompChatExtend.ompPath` if `omp` isn't on the extension host's PATH.
3. Type `/` to see the commands actually available to this session, including installed skills and extensions. VS Code shortcuts are identified separately. Enter submits a prompt; while busy, input uses OMP's queue. The stop button uses OMP's abort; it doesn't declare the session settled.
4. Submit `.` or `c` alone to continue without adding a prompt. On OMP 19.4.8 the sidebar honors the session's `input.continueShortcuts`, including `[]` to send both as ordinary text. Attachments and explicit follow-ups remain ordinary input.

| Want to… | Use |
| --- | --- |
| Change model, effort, queue policy, compaction or retry | **OMP: Session Actions**. The context meter opens this session's native statistics; `/usage` and `/stats` keep their upstream meanings. |
| Inspect goals, phased todos, subagents or side questions | **Session Actions**. Read child detail on demand; BTW answers stay separate unless explicitly injected. |
| Resume, navigate branches, label, fork or export | **OMP: Session History and Branches**, the history button, or a tab's context menu. Restores use exact IDs. An ownership conflict is not permission to fork automatically. |
| Share a transcript | Choose **Share privately…** and confirm the target. OMP publishes it. The full URL is a read capability; the extension does not automatically copy it or add it to chat. |
| Inspect settings, skills, plugins, usage or maintenance operations | **OMP: Operator Actions**. Runs an allowlisted official CLI operation on demand. Changes show the actual target and effect before execution; terminal-only operations explain why. |
| Answer an extension or tool question | Use the native controls above the composer. Answers, cancellation and timeouts belong to the originating session/request. Provider sign-in and sign-out are in the `…` menu. |
| Dictate into a draft or use live audio | **OMP: Voice and Dictation**. Select the OMP host or client device explicitly. Dictation fills a draft and never sends it. Availability depends on OMP configuration, device permissions and provider. |
| Attach editor or terminal context | Paperclip, `@` mentions, paste/drag, or Explorer/editor context actions. Terminal output requires VS Code shell integration and a command captured after the extension activated. |

Collapsed tools mount a summary, not their entire output. Open a result or an older page when you need it. Hidden and background chats continue receiving OMP events without pushing their transcripts through the visible webview. Tool results, forms and markdown are treated as data; the webview cannot invoke arbitrary host commands.

## Settings and shortcuts

Search `ompChatExtend` in Settings. `profile` selects an OMP profile for chat and operator actions. `model`, `thinking`, `approvalMode` and `autoApprove` are launch overrides; the UI doesn't assume unrestricted access. `continueLastSession` restores exact tab identities, not `--continue`. `autoTitle` lets OMP name a new conversation after its first completed turn. `wordPrediction` is off by default and can use the configured model when enabled. `extraArgs` takes individual launch arguments; the tab owns its process mode, workspace and session target.

`Ctrl+Shift+;` opens chat; `Ctrl+Shift+'` sends the current selection. On macOS use `Cmd` instead of `Ctrl`.

## Develop

```sh
npm ci
npm run compile
npm run build
npm run check:omp
```

`check:omp` compares the inventory to the latest stable GitHub release and reports the npm tag separately, since packages can publish later. It never runs on extension activation. Session controls follow the connected OMP. One-shot operator actions support the audited 19.4.7 and 19.4.8 releases; 19.4.5 and 19.4.6 have a narrower saved-session recovery path.

Press **F5** for an Extension Development Host. `npm run package` produces an installable VSIX. Unit tests use `node --test test/*.test.mjs`; optional Chromium and isolated OMP checks are documented in the relevant test files. See [coverage, external boundaries and UI ideas](TODO.md) for what the sidebar deliberately doesn't implement.