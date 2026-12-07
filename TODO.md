# OMP coverage, limits and VS Code opportunities

Baseline: [OMP v19.4.8](https://github.com/can1357/oh-my-pi/releases/tag/v19.4.8). See the [versioned OMP parity design](docs/superpowers/specs/2026-12-06-omp-feature-parity-design.md) for the full inventories: 78 RPC commands, 50 text-capable builtin primaries, 43 TUI-only primaries, 61 CLI primaries and 6 CLI aliases. These are inventory counts, **not** a count of native UI features. Runtime commands, models, tools and permissions depend on the connected process.

## Supported surfaces

- **Session RPC:** dedicated trusted `rpc-ui` process, negotiated framing, scoped prompt/queue/abort lifecycle, model and thinking controls, stats, compaction, retry, histories, trees and labels. OMP owns identity, cost and durable storage. Neither a timed-out write nor a lease conflict is silently retried.
- **Runtime catalog:** advertised builtins, installed skills, extensions, MCP prompts, custom and file commands go to OMP. The client does not crawl the skill directory. `/cd` is an upstream alias of `/move`; repeated `--skill` is a launch option, not a second skills engine.
- **Working UI:** streaming messages, bounded tool summaries, full live output on request, composer drafts, opt-in prediction, terminal/editor context, native forms and approvals, provider account choices, subagents, BTW, goals, todos, voice and dictation.
- **Operator workflows:** search **Operator Actions** by name, alias or effect. It distinguishes official one-shot commands, operations needing confirmation, and external workflows; it does not turn arbitrary text into a CLI invocation. Share is private to the initiating action. No updater, background benchmark or automatic publish.

## External or only partially representable

| Upstream surface | Boundary / available alternative |
| --- | --- |
| TUI extension component factories, keybindings, custom editors, headers, footers, renderers and completion providers | The wire carries structured questions/forms, status, text widgets, titles and tool results, not the component tree or raw terminal input. Use the TUI for its custom presentation. Scripts, remote images and executable form markup do not run in the sidebar. |
| `/plan`, `/plan-review`, `/vibe`, `/loop`, `/pause`, `/schedule`, `/tan`, `/omfg` | These interactive controllers have no equivalent session RPC. No fake prompt, simulated timer, global pause or inferred approval. `/guided-goal` has an SDK helper in 19.4.7 but no RPC kickoff; **Goal** can set a native objective and budget directly. |
| `/fork pane\|window\|tab`, `/record`, `play`, `clip`, native shells/PTY, Tern layouts | A VS Code view isn't a terminal pane, recording, playground or playback stream. Branch/fork uses OMP's durable entries. `/record` is **screen recording**, not dictation. Use the native terminal client for these interfaces. |
| `/extensions` (`/status`), `/agents`, `/setup`, `/skills`, `/git`, `/debug`, `/cleanse`, `/secrets` | Matching safe CLI reports and explicit operations are in **Operator Actions**. This is not the TUI's effective agent control center, staging UI, interactive onboarding, per-session secret store or debugger. Secret input and raw credential extraction stay in the user's terminal. |
| `/collab`, `/join`, `/leave`, `/hotkeys`, `/local`, `/open`, `/copy`, `/delete`, `/exit`, `/quit` | Use OMP for collaboration controllers, terminal shortcuts, session-local directories and deleting journals. The sidebar offers explicit inline editor/link, selection/code copy, full-transcript copy and tab close; these do not reproduce the TUI's selection algorithm or quit VS Code. |
| TUI-only subactions of otherwise supported commands | Native text verbs remain native; the availability of `/advisor` does not export the `/advisor configure` overlay. Reloading commands/skills does not reload installed extension code: restart OMP for new extension hooks/tools. |
| Saved transcript and tool artifacts | OMP pages from the oldest entry. Restoring the latest 80 articles can require reading the whole journal; this isn't repeated per token. Opening an evicted tool result fetches its native row. Uncorrelatable shell rows remain in **History → Messages**. A saved preview is text, not a loaded branch. |
| Hardware, hosted services, credential challenges, long-running dashboards and benchmarks | Sign-in uses OMP; pre-URL secret questions and interactive MCP auth can require OMP's terminal. Live audio needs actual permissions and a provider; a remote OMP host's microphone is not the local device. No provider, audio device, credential broker or dashboard is emulated. |
| VS Code web / untrusted workspace, arbitrary host tools/URI schemes | No local child process in a web-only extension host. Use a trusted local/remote Node extension host. The client advertises no generic VS Code command or filesystem execution capability. |
| `omp browser-relay chill` (19.4.8) | This command restarts the user's browser to change its debugging session. Run it explicitly in a terminal; opening the operator picker never restarts the browser. |

## Resource checks

With either 16 or 256 prior messages, the same 80 live updates used 8,241 serialized bytes at the provider boundary; hidden transcript traffic was zero. At 320×640 in Chromium the stream caused two transcript mutations in both cases (29 and 27 ms including two animation frames). A 2 MiB tool result produced a 2,129-byte tool update before its scope envelope, or a 3,453-byte initial sidebar snapshot. The collapsed card mounted seven descendant elements and no output body.

Display limits: 80 prior articles, 48 parts per article page, 16,384 characters per text preview and 2,000 per tool summary. These are UI limits, not limits on OMP's stored transcript.

## Verified environments

- On Linux, an isolated VS Code 1.149 Extension Development Host ran the official OMP 19.4.7 binary with a local, credential-free model fixture. An OMP extension form returned its keyboard-entered answer; OMP's read tool opened the right file in VS Code. Two used tabs had two live OMP processes. Hiding/revealing did not launch another. Reload released both old children, resumed only the active journal, and reopened the untouched tab under its original ID on demand. Restricted Mode blocked the chat before OMP started.
- The standalone 19.4.8 release also passed native RPC negotiation, session, form and read-only operator probes. Its session-reported continue shortcuts drive the composer; raw form tables retain row or column labels without running source markup.
- Real OMP probes exercised session recovery, lease/branch behavior, history/export, commands, settings, forms and the disabled-dictation refusal. Chromium exercised actual rendering and keyboard interactions. Tests did not publish a session, charge a model provider, revoke an account, install plugins or turn on a microphone. Windows process-tree cancellation was not exercised on a Windows host.

## VS Code ideas (not parity or shipped functionality)

- **Diff or Peek per tool:** open a side-by-side review when OMP supplies both real before/after contents. Never reconstruct a before-image from a filename.
- **Pinned branches/subagents:** inspect a child alongside touched editor ranges, subscribing only while its panel is visible.
- **Preview/pin context:** review exactly which unsaved ranges, diagnostics or terminal output enter the next prompt. Keep pinning explicit per session.
- **Per-tab multi-root selection:** choose one workspace folder for process cwd, CLI actions, history and file navigation together.
- **Turn rollback:** enable only with verified reversible edits and a conflict preview, not a blind revert of the user's working tree.
