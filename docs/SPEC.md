# oh-my-claude: locked specification

Owner: Af. This file is the single source of truth for what oh-my-claude must do. Nothing here is dropped without Af's explicit agreement. New requirements get appended; requirements are never silently removed. Status markers: [done], [todo], [blocked: reason].

## 0. Working rules (apply to every change)
- Never reduce scope silently. If something is impossible or needs a tradeoff, say so plainly and ask first.
- Deletions, pushes to the public repo, credential and config changes, and anything else irreversible or public need Af's explicit yes for that specific action. Deletions must list exactly what will be deleted first. (Lesson from 2026-12-02: a "/tmp sessions" cleanup deleted real sessions.)
- Clean, small commits, with tests for every fix.
- Specs given by Af are recorded here immediately, so he never has to repeat himself.

## 1. Core design (built) [done]
- One omp plugin (`omp plugin install github:avianthonf/oh-my-claude`): an extension plus a daemon. While at least one omp session has it loaded, everything works; when the last closes, everything (Tailscale included) shuts down after a 10 s grace. A setup CLI connection or an in-flight request also keeps it alive.
- Many Claude chats can control different omp sessions at once. Each chat has an id; when two chats attach to the same session it is obvious to both, and omp can find out.
- Remote access: embedded Tailscale (tsnet) with Funnel and a stable URL, OAuth (PKCE, one-time pairing code, sliding refresh), and an IP allowlist using the real Funnel client address. Claude Code on the same machine uses the local socket; from another machine, the tailnet plus a bearer token.
- Session logs: the omp session JSONL is the source of truth.
- Root-level control, through the capability ladder native > wrapper/tmux > PTY > assisted.

## 2. Pending items (do in this order, clean commits) 
1. [todo] Push README (needs Af's yes).
2. [todo] Turn on `collab.autoStart` so `link` works (needs Af's yes).
3. [blocked: Af decision] omp uses the Anthropic subscription OAuth (credential 6). That violates Anthropic's third-party terms, so switch to an API key or OpenRouter.
4. [todo] Re-test the six live-test fixes (reconnect, summary size, collab env, slash command readiness, idle state, session paging).
5. [todo] Test the rest: abort, model switch, subagent list/read/message, takeover, the shim in a real window.
6. [todo] Claude Code same-machine path (install Claude Code; Af signs in).
7. [todo] Claude Code remote path (needs a second device).
8. [todo] Re-test on omp 19.4.1 before updating (Af's yes to update).
9. [todo] Superseded by section 3 (events visible inside omp).
10. [todo] Root cause of the extension disconnect after plan "keep" (pid changed 16808 → 16997). Skipped by Af 2026-12-02; findings: no re-exec, a second omp claimed the session id (pid 16997), ran on pre-33fa15d code, see audit logging (ext_hello/ext_bye/pty_spawn/pty_exit).
11. [todo] File the upstream issues in docs/upstream/ (Af's yes; public).
12. [todo] Signed release: Af generates the minisign key, sets secrets, tags v0.1.0.

## 3. Everything visible inside omp [todo]
- Every message Claude sends to an omp session, and every reply omp sends back to Claude, appears in that omp session's own transcript as it happens, labelled with the chat (e.g. "Claude (chat omc-test): …").
- These are persisted as session entries, so `omp --resume` in that folder (or any later resume) shows the full Claude ↔ omp exchange, not just the "chats attached" notice.
- Attach/detach, plan approvals Claude gave, and the actions Claude took through extra tools are shown too, briefly.

## 4. Conversation-first model [todo]
The product is a three-way conversation: Af ↔ Claude (in Claude), Af ↔ omp (in omp), Claude ↔ omp (through this tool). To Claude, omp is a subagent: Claude messages it and receives its reply when it has fully finished. Claude must never take omp's place.

### 4.1 Default tools (no approval needed)
- `message {session, text}`: send a message to omp as the user. Waits up to the call limit (about 45 s). If omp completes in that time, returns the reply. Otherwise returns `state: running` and the reply arrives through `status`.
- `status {session, wait?}`: returns the session state, and the reply when the state is `completed`. `wait` long-polls up to the call limit.
- Opening a session and listing sessions (needed to have a conversation at all).

### 4.2 Session state machine
- `running`: the main agent or at least one subagent still has turns to finish.
- `completed`: the main agent and all subagents have finished all their turns. Only now is omp's reply considered ready. The reply is the main agent's final message, plus a short note of subagent outcomes.
- `waiting`: omp is blocked on input (plan review, ask dialog, approval). Without this state Claude would wait forever. It carries what is being asked, and Claude replies with `message` or the approved `answer` tool.
- `failed`: unrecoverable; Claude should stop waiting and tell Af. Examples: the process crashed, auth expired, or a network/provider error persisted after omp's own retries. Included because otherwise a dead session looks like a long-running one.

### 4.3 Extra tools (behind per-tool manual approval)
control (abort, model, thinking, mode, compact, slash commands, screen, settings), answer, agents, exec, link, rpc_raw, takeover, close.
- Each is marked destructive/non-read-only, so the client defaults to asking.
- Af sets, once, in claude.ai (Customize → Connectors → oh-my-claude) and in Claude Code permissions: message/status/sessions = Always allow; everything else = Needs approval.
- Server-side backstop: extra tools can be disabled entirely in remote.json.
- Tool descriptions tell Claude to prefer `message`, and to use extra tools only when the conversation can't do the job or Af asks.

## 5. Parity [todo]
The MCP server (Claude Code: stdio, local and remote) exposes exactly the same tools, behaviour and approvals model as the claude.ai connector.

## 6. Known platform limits (not fixable here)
- Claude can't be woken by omp. Claude sees omp's reply only during a turn (while waiting via `status`) or on Af's next message.
- A single tool call is cut off around 60 s on claude.ai, so long omp runs are followed by repeated `status` waits within one Claude turn.
- A chat keeps the tool list it loaded at its start. After tools change, start a new chat.
- Connectors can only be added from claude.ai on the web.
