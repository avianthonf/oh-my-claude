# oh-my-claude: locked specification

Owner: Af. This file is the single source of truth for what oh-my-claude must do. Nothing here is dropped without Af's explicit agreement. New requirements get appended; requirements are never silently removed. Status markers: [done], [todo], [blocked: reason].

## 0. Working rules (apply to every change)
- Never reduce scope silently. If something is impossible or needs a tradeoff, say so plainly and ask first.
- Deletions, pushes to the public repo, credential and config changes, and anything else irreversible or public need Af's explicit yes for that specific action. Deletions must list exactly what will be deleted first. (Lesson from 2026-12-02: a "/tmp sessions" cleanup deleted real sessions.)
- No service, launch-agent or login-item registration, ever (omp services included). The daemon lives only while an omp session with the extension, a CLI connection or an in-flight request holds it (§1); it is spawned detached (own session) by the extension, so it survives the spawning shell without any registration. (Lesson from 2026-12-03.)
- Tests never make model calls (Af 2026-12-03). E2Es may start a real omp but never prompt it. The prompting E2Es were deleted then (attach, continuation, mcp-http, reconnect, run-state, update, visibility, window-run; a3 abort/subagents/takeover; binding second-omp; plan refine/execute); the "verified by" notes in §2–§4 that name them record what was verified at the time.
- E2Es use the local scripted mock provider; real model calls are never made. (Af/Claude 2026-12-03)
- Clean, small commits, with tests for every fix.
- Specs given by Af are recorded here immediately, so he never has to repeat himself.

## 1. Core design (built) [done]
- One omp plugin (`omp plugin install github:avianthonf/oh-my-claude`): an extension plus a daemon. While at least one omp session has it loaded, everything works; when the last closes, everything (Tailscale included) shuts down after a 10 s grace. A setup CLI connection or an in-flight request also keeps it alive.
- Many Claude chats can control different omp sessions at once. Each chat has an id; when two chats attach to the same session it is obvious to both, and omp can find out.
- Remote access: embedded Tailscale (tsnet) with Funnel and a stable URL, OAuth (PKCE, one-time pairing code, sliding refresh), and an IP allowlist using the real Funnel client address. Claude Code on the same machine uses the local socket; from another machine, the tailnet plus a bearer token.
- Session logs: the omp session JSONL is the source of truth.
- Root-level control, through the capability ladder native > wrapper/tmux > PTY > assisted.
- Plan mode: earlier builds started sessions in plan mode by default (`sessions open` plan=true unless plan:false) and entered plan mode on a live session's first chat attach (superseded by Af 2026-12-03: bridge never forces plan mode; omp config decides). `open` without a plan flag and every attach leave the mode alone; plan:true/false on `open` are explicit opt-ins; restores keep omp's choice. Plan review as a conversation turn (§4.1) is unchanged.

## 2. Pending items (do in this order, clean commits) 
1. [done 2026-12-04, Af's yes] Pushed all local commits (33fa15d..293f82b) to github.com/avianthonf/oh-my-claude after a clean gitleaks scan of the full history (64 commits) and a personal-data grep (no transcripts, home paths, audit logs or tokens).
2. [done 2026-12-02, Af's yes] `collab.autoStart: view` in Af's `~/.omp/agent/config.yml` (appended, nothing else changed). Least privilege: `link` gives view links; control links are refused by omp ("host … does not publish control access"). Verified: `link` on a live session returned an `https://my.omp.sh/#…` view URL.
3. [deferred by Af 2026-12-02: keeps subscription OAuth for now; ToS risk noted] omp uses the Anthropic subscription OAuth (credential 6), which violates Anthropic's third-party terms; the alternative is an API key or OpenRouter.
4. [done 2026-12-02] Re-test the six live-test fixes over a real MCP client on HTTP `/mcp` (test/e2e/mcp-http.e2e.test.ts): plan keep stays bound with planReview native, isIdle false during a turn, every summarized event under 4 KB, link, slash command typed over a real ghost suggestion (omp `composer.predictions`, default on; the predictor skips trivial turns), session paging; reconnect in reconnect.e2e.
5. [done 2026-12-02 except shim-in-real-window, which needs Af] test/e2e/a3.e2e.test.ts: abort (a running `sleep 60` never writes its file), model switch (get_state shows the new model), subagent list/read/message (message reaches the subagent only via the main agent: `subagents: "viaAgent"`; omp exposes no subagent registry to extensions, so `steer_subagent` is unsupported), takeover (refused for a session with no saved turns, since omp cannot `--restore` it; after one turn the session moves to a daemon PTY and the old window's omp exits). E2E-spawned omp now runs the repo's extension, not the installed plugin copy (`OMC_EXTENSION_ENTRY`); before this, E2Es tested the installed extension.
6. [todo] Claude Code same-machine path (install Claude Code; Af signs in).
7. [todo] Claude Code remote path (needs a second device).
8. [deferred by Af 2026-12-02] Re-test on omp 19.4.1 before updating. Everything stays pinned to 19.3.0 behaviour.
9. [done: superseded by §3] Superseded by section 3 (events visible inside omp). (clarified 2026-12-02)
10. [todo] Root cause of the extension disconnect after plan "keep" (pid changed 16808 → 16997). Skipped by Af 2026-12-02; findings: no re-exec, a second omp claimed the session id (pid 16997), ran on pre-33fa15d code, see audit logging (ext_hello/ext_bye/pty_spawn/pty_exit).
11. [done 2026-12-04, Af's yes] Filed upstream on omp 19.3.0: can1357/oh-my-pi#21766 (extension API for non-TUI frontends) and #21767 (ctx.queue and ctx.subagents), with public links and an offer to implement.
12. [blocked: Af's minisign key] Signed release: Af generates the minisign key, sets secrets, tags v0.1.0. Everything else is prepared; exact commands in docs/RELEASE.md (2026-12-04).
13. [done] A second hello for a session whose extension connection is still open must not take over the binding: the live connection wins; the newcomer gets "session already attached by pid X", is logged (`ext_rejected`) and goes inert. Takeover only after the old connection closed (incl. the reattach window). A spawn token whose session is bound to a live connection is ignored. (added 2026-12-02)
14. [done] The extension loads at most once per omp process (daemon `-e` plus the installed plugin): a process-wide guard symbol; the first copy wins. (added 2026-12-02)
15. [done] Plugin updates replace the daemon safely. Daemon and extension compute a content hash of the installed src/ tree. A hello carrying the installed hash, differing from the running daemon's, starts a drain: new spawns are refused ("daemon updating to new oh-my-claude code, retry in a moment"); the daemon waits until no request is in flight and no spawned session is busy, notifies attached chats, records spawned sessions in restore.json and exits; the next daemon restores them with --restore and reattaches their chats. (added 2026-12-02)
16. [todo] [UNVERIFIED] Possible duplicate "Claude (chat X) attached" row after a plan "keep": omp reloads the extension; a chat attaching between the reload and the welcome may be logged twice. Not seen in tests. (added 2026-12-03)
17. [todo] CIMD support (Client ID Metadata Document) so claude.ai's recommended "Use Claude's published identity" OAuth option works; today only DCR ("Register automatically") works. Not this phase. (added 2026-12-04)

## 3. Everything visible inside omp [done 2026-12-02: prompts carry "[Claude · chat <id>] "; one-line display-only rows (omp `excludeFromContext` custom messages, kept out of the model's context) for "→ sent to Claude (chat X), run N", attach/detach, plan approvals/feedback via message, and "Claude (chat X) ran: <tool> <args>" for control/exec/agents/answer/link/rpc_raw/takeover; verified live on `omp --resume` by test/e2e/visibility.e2e.test.ts]
- Every message Claude sends to an omp session, and every reply omp sends back to Claude, appears in that omp session's own transcript as it happens, labelled with the chat (e.g. "Claude (chat omc-test): …").
- These are persisted as session entries, so `omp --resume` in that folder (or any later resume) shows the full Claude ↔ omp exchange, not just the "chats attached" notice.
- Attach/detach, plan approvals Claude gave, and the actions Claude took through extra tools are shown too, briefly.
- (clarified 2026-12-02, confirmed by the resume E2E) Claude's messages carry the label in the prompt text itself, as the prefix "[Claude · chat <id>] ", so the model sees who is speaking and no duplicate entry is needed. Non-prompt items (attach/detach, approvals, extra-tool actions) are display-only persisted entries; they render on `--resume` (omp 19.3.0).

## 4. Conversation-first model [todo]
The product is a three-way conversation: Af ↔ Claude (in Claude), Af ↔ omp (in omp), Claude ↔ omp (through this tool). To Claude, omp is a subagent: Claude messages it and receives its reply when it has fully finished. Claude must never take omp's place.

### 4.1 Default tools (no approval needed) [done 2026-12-02: `message` tool (send merged in; optional mode), `status` long-poll with `howToAnswer` when waiting, conversation-first tool descriptions; subagent delivery rule by timestamps (run-state.ts subagentLive); E2E test/e2e/run-state.e2e.test.ts run 3, test/e2e/mcp-http.e2e.test.ts]
- `message {session, text}`: send a message to omp as the user. Waits up to the call limit (about 45 s). If omp completes in that time, returns the reply. Otherwise returns `state: running` and the reply arrives through `status`.
- `status {session, wait?}`: returns the session state, and the reply when the state is `completed`. `wait` long-polls up to the call limit.
- Opening a session and listing sessions (needed to have a conversation at all).
- A plan review is a conversation turn (decided by Af 2026-12-02): while one is pending, `message {text}` requests changes with that text as feedback, and `message {approve: true, how?: "keep"|"compact"|"execute"}` approves (default "keep"). save, reject, tiers/role and every other choice stay in the approval-gated `answer`. `status` says so in `howToAnswer`.
- Opening a session spawns a process and needs no approval; this is a deliberate decision, not a read-only claim. (clarified 2026-12-02)

### 4.2 Session state machine [done 2026-12-02: src/daemon/run-state.ts (reducer + unit tests), `status` tool, `send` returns runId, `run_state` transitions in the audit log; live E2E test/e2e/run-state.e2e.test.ts covers a background subagent, the parked case and run identity]
- `running`: the main agent or at least one subagent still has turns to finish.
- `completed`: the main agent and all subagents have finished all their turns. Only now is omp's reply considered ready. The reply is the main agent's final message, plus a short note of subagent outcomes.
- `waiting`: omp is blocked on input (plan review, ask dialog, approval). Without this state Claude would wait forever. It carries what is being asked, and Claude replies with `message` or the approved `answer` tool.
- `failed`: unrecoverable; Claude should stop waiting and tell Af. Examples: the process crashed, auth expired, or a network/provider error persisted after omp's own retries. Included because otherwise a dead session looks like a long-running one.
- (clarified 2026-12-02) `completed` = main agent idle AND no live subagent AND a 2 s settle window with no new activity; any new activity (e.g. async subagent results arriving as a new main turn) reopens `running`. Background bash jobs and services do not block `completed`; they are listed in the reply note.
- (clarified 2026-12-02) Subagent liveness: subagent transcripts (`<session>/<AgentId>.jsonl`) are the reliable baseline; extension reporting from subagent sessions is used only once its in-process/session-id mapping is proven.
- (clarified 2026-12-02) `waiting` for ask/approval dialogs is detected from a `tool_execution_start` with no matching end, with the screen as fallback. Answering works where keys are reachable (spawned PTY, shim, tmux); elsewhere `waiting` says "answer in the omp window", never a silent hang. Spawned sessions are always PTY.
- (clarified 2026-12-02) `failed` signals: (1) process death (socket closed and no reattach within the window, or the PTY/tmux child exited); (2) a terminal provider/auth/network error after omp's own retries; (3) a stuck session (no events, no transcript growth) is reported as `running` with `stale: true`, never as `failed`.

### 4.3 Extra tools (behind per-tool manual approval) [done 2026-12-03: src/mcp/tools.ts (close_session and takeover split out of sessions via fixedArgs; default tools sessions/message/status; annotations; registerTools disabled param), src/remote/config.ts + http.ts (disabledTools backstop per request), README "Tool approvals"; tests test/mcp/tools.test.ts, test/remote/http.test.ts (disabledTools), test/e2e/mcp-http.e2e.test.ts tool list]
control (abort, model, thinking, mode, compact, slash commands, screen, settings), answer, agents, exec, link, rpc_raw, takeover, close.
- Each is marked destructive/non-read-only, so the client defaults to asking.
- (clarified 2026-12-02) Tool annotations are hints only; whether clients ask by default is unverified. The real controls are Af's per-tool client settings (documented exactly in the README) and the server-side backstop.
- Af sets, once, in claude.ai (Customize → Connectors → oh-my-claude) and in Claude Code permissions: message/status/sessions = Always allow; everything else = Needs approval.
- Server-side backstop: extra tools can be disabled entirely in remote.json.
- (clarified 2026-12-02) The backstop is per-tool enable/disable in remote.json; default all enabled, since Af controls approvals in the clients.
- Tool descriptions tell Claude to prefer `message`, and to use extra tools only when the conversation can't do the job or Af asks.

## 5. Parity [todo]
The MCP server (Claude Code: stdio, local and remote) exposes exactly the same tools, behaviour and approvals model as the claude.ai connector.

## 6. Known platform limits (not fixable here)
- Claude can't be woken by omp. Claude sees omp's reply only during a turn (while waiting via `status`) or on Af's next message.
- A single tool call is cut off around 60 s on claude.ai, so long omp runs are followed by repeated `status` waits within one Claude turn.
- A chat keeps the tool list it loaded at its start. After tools change, start a new chat.
- Connectors can only be added from claude.ai on the web.

## 7. Fresh-install experience [todo] (Af 2026-12-03)
- Goal: someone with only a fresh omp install gets from zero to a working claude.ai connector with: one plugin install command, one `oh-my-claude setup` command, the Tailscale sign-in, and the claude.ai form. No Go, Nix, Bun or manual PATH edits.
- `oh-my-claude setup` is an interactive, re-runnable wizard; each step skips itself if already done. `--yes` never silently approves rc edits or deletions and prints every change it made.
  1. [done 2026-12-04: src/setup/path.ts, test/setup/path.test.ts] Put the launcher on PATH: no rc edit if `~/.local/bin` is already on PATH; otherwise pick the right rc file (macOS login shells: `.zprofile` vs `.zshrc`), explain why, show the exact line and ask before editing.
  2. [done 2026-12-04: src/setup/path.ts shimStep] Offer the shim (y/n).
  3. [done 2026-12-04: src/setup/sidecar.ts, test/setup/sidecar.test.ts; real download unverified until v0.1.0] Get the sidecar: signed-release download (minisign over sha256sums); local build only as a maintainer fallback (`OMC_SETUP_BUILD_SIDECAR=1`, Go on PATH, never after a rejected signature).
  4. [done 2026-12-04: src/setup/remote.ts remoteStep, enableAndWait in src/remote-cli/commands.ts; tests test/setup/remote.test.ts; live Tailscale run is part of the acceptance gate] Run remote setup with the exact Tailscale admin-console fixes.
  5. [done 2026-12-04: src/setup/remote.ts pairStep; `remote status` reports `connectors` (src/remote/oauth.ts connectorCount, test/remote/connectors.test.ts), so the step skips once a connector is authorized] Pair.
  6. [done 2026-12-04: src/setup/instructions.ts claudeAiStep, test/setup/instructions.test.ts; README quick start rewritten around `setup`] Print the connector URL and the exact claude.ai "Add custom connector" choices: Authentication = Sign in now; OAuth client = "Register automatically" (NOT the recommended "Use Claude's published identity", which needs CIMD, item 17); Transport = Streamable HTTP; plus the per-tool approval settings of §4.3.
  7. [done 2026-12-04: claudeCodeStep, also `install-claude-code`; server name `oh-my-claude`; remote path no longer needs Bun but stays unverified until item 7] Print the same for Claude Code (stdio local and remote).
- [blocked: Af's minisign key] Signed release v0.1.0 (item 12). Everything else is prepared so cutting it is the only remaining step; exact commands in docs/RELEASE.md. Order: generate key → commit pinned pubkey → set secrets → tag.
- The public repo must be pushed before any fresh-install test, since the plugin installs from GitHub.
- Acceptance (release gate) [todo]: a fresh install on a clean macOS user account, and a Linux container for the CLI/daemon parts, following ONLY the README, with every friction point logged and fixed.
