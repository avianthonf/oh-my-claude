# oh-my-claude

Control [omp (Oh My Pi)](https://github.com/can1357/oh-my-pi) from Claude: from claude.ai (web, desktop, phone) or from Claude Code. Claude can open omp sessions in any folder, send messages, review and approve plans, change models and settings, run commands, read subagents and get a live watch link.

It's one omp plugin. While at least one omp window is open, a small background helper runs and is reachable by Claude. When you close the last omp window, it shuts down, including the remote connection.

## Quick start

You only do this once, on the machine that runs omp. You need omp and nothing else: no Go, Bun or Nix.

### 1. Install the plugin

```sh
omp plugin install github:avianthonf/oh-my-claude
```

This also writes an `oh-my-claude` command to `~/.local/bin`.

### 2. Run the setup wizard

```sh
~/.local/bin/oh-my-claude setup
```

It walks through every step below and asks before changing anything. Each step skips itself once done, so you can rerun it any time (for example after fixing something it pointed out). `--dry-run` shows what it would do; `--yes` approves every question but still prints each one and each change.

1. **PATH.** If `~/.local/bin` isn't on your PATH, it shows the exact line and the file it would add it to (`~/.zprofile` for zsh on macOS, because Terminal opens login shells; `~/.zshrc`/`~/.bashrc` on Linux; `~/.bash_profile` for bash on macOS; fish's `conf.d`). Open a new terminal afterwards. From then on, plain `oh-my-claude` works.
2. **Shim (optional, recommended).** Lets Claude fully control every omp window you open, including slash commands and dialogs. Open a new terminal afterwards so plain `omp` goes through it.
3. **Sidecar.** Downloads the remote helper `omc-tsnet` from the signed GitHub release and checks its signature. Nothing is installed if the check fails.
4. **Remote access.** Starts Tailscale. The first time, it prints `sign in: https://login.tailscale.com/…`: open it, sign in (a free account is fine) and approve the node `oh-my-claude`. The login is saved. If it prints a fix, do it, then rerun `oh-my-claude setup`:
   - `https_disabled`: open https://login.tailscale.com/admin/dns and click **Enable HTTPS**.
   - `funnel_not_allowed`: open https://login.tailscale.com/admin/acls/file and **add** this block (don't replace the file), then save:
     ```json
     "nodeAttrs": [{"target": ["autogroup:member"], "attr": ["funnel"]}]
     ```
   Done when it prints `ready: connector URL https://oh-my-claude.<your-tailnet>.ts.net/mcp`. The URL never changes.
5. **Pairing code.** A 6-word one-time code, valid for 10 minutes. If it expires, run `oh-my-claude remote pair`.
6. **claude.ai.** It prints the URL and the exact form choices; they're also below.
7. **Claude Code.** It prints the commands; they're also below.

> **Updating:** run the same `omp plugin install …` command again, then close all omp windows, wait about 10 seconds, and open omp again.

### 3. Add the connector on claude.ai

1. **Open an omp window and keep it open.** Claude can only reach omp while at least one omp window is running.
2. On **claude.ai in a browser** (connectors can't be added from the phone app): **Settings → Connectors → Add custom connector**. Paste the connector URL and choose:

   | Setting | Choose |
   |---|---|
   | Authentication | **Sign in now** |
   | OAuth client | **Register automatically**. Not the recommended "Use Claude's published identity": oh-my-claude doesn't support it yet. |
   | Request headers | leave empty |
   | Transport | **Streamable HTTP** |

3. Click **Connect**. On the page that opens, type the pairing code, leave all three permissions ticked, and click **Authorize**. Your omp window shows `Claude connector authorized: …`.
4. Set the [tool approvals](#tool-approvals).
5. **Start a new Claude chat** so the tools load, and ask Claude to list your omp sessions.

That's it. The connector now works from claude.ai web, desktop and the phone app whenever an omp window is open.

### Claude Code (optional)

**Same machine as omp:**

```sh
claude mcp add oh-my-claude -- oh-my-claude mcp
```

There's no token or login: it talks to the local helper directly.

**A different machine:** see [Connect Claude Code from another machine](#connect-claude-code-from-another-machine).

## Troubleshooting

| What you see | What to do |
|---|---|
| Several different Tailscale login links in a row | Update the plugin (step 1). If it still happens, check `~/.omp/run/oh-my-claude/sidecar.log`. |
| claude.ai: "Couldn't register with … sign-in service" | Make sure an omp window is open, then update the plugin and retry. Blocked requests are logged in `~/.omp/run/oh-my-claude/audit.jsonl` (`ip_blocked`). |
| Consent page says `response_type must be code` | You're on an old version. Update the plugin, restart omp, get a new pairing code and retry. |
| "Pairing code not accepted" | Codes work once and expire after 10 minutes. Run `oh-my-claude remote pair` again. |
| Claude can't see the tools | Start a new chat after adding the connector, and keep an omp window open. |
| Claude says a command is `assisted` | That omp window wasn't started through the shim. Run `oh-my-claude install-shim`, open a new terminal, and start omp again. |

## Connect Claude Code from another machine

Not yet tested on a second device. Both machines must be on the same Tailscale network.

1. On the Claude Code machine: install omp and this plugin (`omp plugin install github:avianthonf/oh-my-claude`), then run `~/.local/bin/oh-my-claude setup`. Only the PATH and sidecar steps are needed there.
2. On the omp machine: `oh-my-claude remote token` (shown once; copy it), and add the Claude Code machine's Tailscale login to `"tailnetUsers"` in `~/.omp/oh-my-claude/remote.json`.
3. On the Claude Code machine:

   ```sh
   claude mcp add oh-my-claude -e OMC_TOKEN=<token> -- oh-my-claude mcp --remote oh-my-claude
   ```

## Capability ladder

For each session, oh-my-claude uses the strongest route available:

1. **Native extension**: the omp extension talks to the daemon directly. Full state, plan review, and notices.
2. **Wrapper shim**: `install-shim` routes interactive omp through `oh-my-claude wrap`, which runs omp on a PTY and exposes its screen and keyboard over a socket.
3. **tmux / zellij**: sessions running in a multiplexer pane can be read and typed into through the pane.
4. **PTY**: sessions the daemon starts itself in a PTY.
5. **Assisted**: none of the above. Claude can see what the extension reports, and a human answers dialogs in the session window.

Lower rungs lose capability. See Known limitations.

### Wrapper shim

`install-shim` writes a small `omp` script that finds the real omp on PATH (skipping itself). When both stdin and stdout are terminals, it runs omp under `oh-my-claude wrap`. Otherwise (pipes, scripts, `--mode rpc`) it execs the real omp directly.

The wrapper is byte-transparent: keystrokes go to omp unchanged and output comes back unchanged, so the terminal behaves as if omp were run directly. Non-TTY invocations are passed straight through with no PTY and no change in behavior.

## Security model

- **Funnel is public.** The `/mcp` endpoint is reachable from the internet through Tailscale Funnel. It is protected by the layers below.
- **OAuth 2.1 with PKCE (S256)** for Funnel clients. Access tokens last one hour. Refresh tokens rotate on every use, slide while in use, and expire after 90 days unused. Reusing a rotated token revokes the whole family.
- **Pairing code.** Authorization needs a one-time code from `oh-my-claude remote pair`.
- **Scopes.** `omc:read` (events, link view, session list), `omc:control` (other session control), `omc:exec` (shell jobs and raw RPC). All are pre-checked by default.
- **IP allowlist, enforced by default.** Funnel requests must come from an address in `allow`, default `160.79.104.0/21` (Anthropic's range). Requests from other addresses get 403 and an audit entry. If a blocked request carries an otherwise valid token, you get an alert (at most one per IP per hour) with the command to allow it: `oh-my-claude remote allow <ip>/32`. Set `allowMode` to `report` in `remote.json` to log without blocking.
- **Tailnet path.** Requests over the tailnet need `Authorization: Bearer <token>` from `oh-my-claude remote token`, and the caller's tailnet login (from WhoIs) must be in `tailnetUsers` or carry a tag in `tailnetTags`. There is no OAuth on this path.
- **Revoke everything.** `oh-my-claude remote revoke --all` invalidates all OAuth and tailnet credentials.
- **Audit log.** Authorizations, refusals, and revocations are recorded.

Other commands: `oh-my-claude remote enable|disable|status`, `oh-my-claude remote allow <cidr>`.

## Tool approvals

Default tools are `sessions`, `message` and `status`. Every other tool (`control`, `events`, `answer`, `agents`, `exec`, `link`, `rpc_raw`, `close_session`, `takeover`) changes omp state or runs commands, so approve those per tool.

- **claude.ai:** Customize → Connectors → oh-my-claude. Set `sessions`, `message` and `status` to "Always allow", and every other tool to "Needs approval".
- **Claude Code:** in `~/.claude/settings.json`, allow the default tools of the `oh-my-claude` server (the name from `claude mcp add oh-my-claude`). Other tools then prompt:

  ```json
  { "permissions": { "allow": ["mcp__oh-my-claude__sessions", "mcp__oh-my-claude__message", "mcp__oh-my-claude__status"] } }
  ```

- **Backstop:** `"disabledTools": ["exec", "rpc_raw"]` in `~/.omp/oh-my-claude/remote.json` hides those tools from remote clients (funnel and tailnet), applied per request. Only extra tools can be disabled. The local stdio server is not affected.
- Tool annotations are hints only; the clients decide what to ask.

## Maintainer

### Installing your own build

Install the plugin from a committed revision, never from the working tree, so half-written edits never go live:

```sh
oh-my-claude dev install-stable [<commit>]   # default HEAD
```

This checks the commit out, detached, in a git worktree at `~/.omp/oh-my-claude/stable`, installs its dependencies, and runs `omp plugin install` on it. To update, run the tests, then run the command again with the newer commit. Running omp sessions pick up the new code via the daemon's update drain.

Release signing and cutting a release: see [docs/RELEASE.md](docs/RELEASE.md). Never let an agent generate the signing key. Until the public key is pinned in `src/remote-cli/verify.ts`, the sidecar can't be downloaded; maintainers build it locally with `OMC_SETUP_BUILD_SIDECAR=1 oh-my-claude setup` (needs Go).

## Known limitations

- **Dialogs need a human in plain sessions.** An `ask` dialog in a live session without a wrapper, tmux pane, or PTY can only be answered in the session window. See [01](docs/upstream/01-extension-api-non-tui.md).
- **Exec of built-in tools is unsupported.** `exec` with `kind: "tool"` is refused until omp ships `invoke_tool`. See [01](docs/upstream/01-extension-api-non-tui.md).
- **Takeover is refused while the queue has messages.** The extension cannot read queue contents, so a busy session with a non-empty queue cannot be taken over. See [02](docs/upstream/02-queue-and-subagents.md).
- **Subagent message and cancel are relayed through the main agent.** They are reported as `viaAgent`, cost a model turn, and depend on the model complying. See [02](docs/upstream/02-queue-and-subagents.md).
- **Attach notices depend on undocumented display behavior.** The notice shown when a session is attached uses `appendEntry`, whose display behavior omp does not document. See [01](docs/upstream/01-extension-api-non-tui.md).
- **Keys typed before the first draw are dropped.** omp ignores keystrokes that arrive before its first screen draw. Wait for the startup tip line before typing.
- **Anthropic IP range changes trigger alerts.** If Anthropic changes the outbound range, requests are blocked and you get the alert. Update `allow` with `oh-my-claude remote allow <cidr>`.

## License

MIT. See [LICENSE](LICENSE).
