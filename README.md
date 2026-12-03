# oh-my-claude

Control [omp (Oh My Pi)](https://github.com/can1357/oh-my-pi) from Claude: from claude.ai (web, desktop, phone) or from Claude Code. Claude can open omp sessions in any folder, send messages, review and approve plans, change models and settings, run commands, read subagents and get a live watch link.

It's one omp plugin. While at least one omp window is open, a small background helper runs and is reachable by Claude. When you close the last omp window, it shuts down, including the remote connection.

## Quick start

You only do this once. Steps 1–3 happen in your terminal on the machine that runs omp. Step 4 happens on claude.ai.

### 1. Install the plugin

```sh
omp plugin install github:avianthonf/oh-my-claude
```

This also installs an `oh-my-claude` command in `~/.local/bin`. If your shell can't find it, add that folder to your PATH (zsh shown):

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && export PATH="$HOME/.local/bin:$PATH"
oh-my-claude remote status        # should print: remote: disabled … sidecar: stopped
```

Recommended: let Claude fully control every omp window you open, including slash commands and dialogs:

```sh
oh-my-claude install-shim
```

Open a **new** terminal afterwards so plain `omp` goes through the shim.

> **Updating:** run the same `omp plugin install …` command again, then close all omp windows, wait about 10 seconds, and open omp again.

### 2. Get the remote helper (sidecar)

Until the first signed release is published, build it locally. You need Go; this uses Nix to get it temporarily:

```sh
cd ~/Projects/oh-my-claude/sidecar && nix shell nixpkgs#go -c sh -c 'CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$HOME/.omp/oh-my-claude/bin/omc-tsnet" .'; cd -
"$HOME/.omp/oh-my-claude/bin/omc-tsnet"     # prints: usage: omc-tsnet serve|client [flags]
```

(Change the first path to wherever you cloned this repo. Once signed releases exist, `remote setup` downloads and verifies the sidecar for you and this step disappears.)

### 3. Turn on remote access

```sh
oh-my-claude remote setup
```

- **First time:** it prints `sign in: https://login.tailscale.com/…`. Open it, sign in to Tailscale (a free account is fine) and approve the node `oh-my-claude`. You only do this once, because the login is saved.
- **If it prints a fix,** do it, then run `remote setup` again:
  - `https_disabled`: open https://login.tailscale.com/admin/dns and click **Enable HTTPS**.
  - `funnel_not_allowed`: open https://login.tailscale.com/admin/acls/file and **add** this block (don't replace the file), then save:
    ```json
    "nodeAttrs": [{"target": ["autogroup:member"], "attr": ["funnel"]}]
    ```
- **Done when** it prints `ready: connector URL https://oh-my-claude.<your-tailnet>.ts.net/mcp`. Copy that URL. It never changes.

### 4. Add the connector on claude.ai

1. **Open an omp window and keep it open.** Claude can only reach omp while at least one omp window is running.
2. Get a one-time code, which is valid for 10 minutes:
   ```sh
   oh-my-claude remote pair
   ```
3. On **claude.ai in a browser** (connectors can't be added from the phone app): **Settings → Connectors → Add custom connector**. Paste the URL from step 3 and choose:

   | Setting | Choose |
   |---|---|
   | Authentication | **Sign in now** |
   | OAuth client | **Register automatically** (not "Use Claude's published identity") |
   | Request headers | leave empty |
   | Transport | **Streamable HTTP** |

4. Click **Connect**. On the page that opens, type the 6-word code, leave all three permissions ticked, and click **Authorize**. Your omp window shows `Claude connector authorized: …`.
5. **Start a new Claude chat** so the tools load, and ask Claude to list your omp sessions.

That's it. The connector now works from claude.ai web, desktop and the phone app whenever an omp window is open.

### Claude Code (optional)

**Same machine as omp:**

```sh
claude mcp add omp -- oh-my-claude mcp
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

This path needs **Bun** on the Claude Code machine (https://bun.sh), and that machine must be on the same Tailscale network. On the omp machine:

```sh
oh-my-claude remote token     # shown once; copy it
```

On the Claude Code machine:

```sh
claude mcp add omp -e OMC_TOKEN=<token> -- bunx github:avianthonf/oh-my-claude mcp --remote oh-my-claude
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
- **Claude Code:** in `~/.claude/settings.json`, allow the default tools of the `omp` server (the name from `claude mcp add omp`). Other tools then prompt:

  ```json
  { "permissions": { "allow": ["mcp__omp__sessions", "mcp__omp__message", "mcp__omp__status"] } }
  ```

- **Backstop:** `"disabledTools": ["exec", "rpc_raw"]` in `~/.omp/run/oh-my-claude/remote.json` hides those tools from remote clients (funnel and tailnet), applied per request. Only extra tools can be disabled. The local stdio server is not affected.
- Tool annotations are hints only; the clients decide what to ask.

## Maintainer

### Installing your own build

Install the plugin from a committed revision, never from the working tree, so half-written edits never go live:

```sh
oh-my-claude dev install-stable [<commit>]   # default HEAD
```

This checks the commit out, detached, in a git worktree at `~/.omp/oh-my-claude/stable`, installs its dependencies, and runs `omp plugin install` on it. To update, run the tests, then run the command again with the newer commit. Running omp sessions pick up the new code via the daemon's update drain.

Release signing uses minisign. Never let an agent generate the key.

1. Generate the key pair locally (on your machine, not in CI or by an agent):

   ```sh
   minisign -G
   ```

2. Add GitHub Actions secrets in the repository settings:
   - `MINISIGN_SECRET_KEY`: the contents of the secret key file
   - `MINISIGN_PASSWORD`: the key's password

3. Paste the public key (the base64 line from `minisign.pub`, second line) into `MINISIGN_PUBKEY` in `src/remote-cli/verify.ts`. Until this is set, `remote setup` refuses to install the sidecar, by design.

4. Cut a release by pushing a tag `vX.Y.Z`. The release workflow (`.github/workflows/release.yml`) builds `omc-tsnet` for darwin and linux, writes `sha256sums.txt`, signs it with minisign, and uploads everything to the GitHub release.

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
