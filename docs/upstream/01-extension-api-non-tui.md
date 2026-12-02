# Extension API for non-TUI frontends

Repo: github.com/can1357/oh-my-pi.

## Motivation

oh-my-claude drives live omp sessions from Claude (claude.ai connector and Claude Code) over MCP. The extension (`src/extension/index.ts`) runs inside omp and forwards state to the daemon. Three gaps in the extension API block a complete non-TUI frontend:

1. **Slash commands cannot be run programmatically.** In `--mode rpc`, `/plan`, `/collab`, `/goal`, `/loop`, `/vibe`, and `/tree` are not routed; they reach the model as plain text. `get_available_commands` lists only the commands that do route.
2. **Dialogs cannot be answered from an extension.** When the model calls the `ask` tool, the session blocks on a dialog that only the TUI can answer. Plan review is the exception (`ctx.resolvePlanReview`). Every other dialog kind is unanswerable from RPC.
3. **Built-in tools cannot be invoked.** `ctx.invokeTool` only runs the same-name built-in. We cannot run an arbitrary built-in tool (for example `ask` or `read`) on behalf of a remote client.

Evidence from the oh-my-claude E2E suite (`test/e2e`): the `ask` case cannot complete without a human at the terminal, and the `exec` op's `kind: "tool"` is rejected with "needs upstream invoke_tool".

## Current workaround

- Slash commands: the daemon sends the equivalent RPC frames where they exist. Commands with no RPC equivalent are unsupported and reported as `unsupported`.
- Dialogs: when a wrapper, PTY, or tmux pane is attached, the daemon captures the screen when the `ask` tool opens and types raw keys into the pane. The keys are sent only after the screen still shows the captured prompt line (`src/daemon/state.ts`, answer op). Without an attached terminal, the answer must come from the human in the session window.
- `invokeTool`: reported `unsupported`; `exec` with `kind: "tool"` throws.

## Proposed API

Extension context additions:

```ts
interface ExtensionContext {
  // Run a slash command as if typed by the user. Resolves with the command's result or rejects.
  runCommand(name: string, args?: string): Promise<CommandResult>;

  ui: {
    // Pending dialogs as data, so a non-TUI frontend can list them.
    pendingDialogs(): PendingDialog[];
    // Resolve a pending dialog by request id with a typed answer.
    resolveDialog(requestId: string, answer: DialogAnswer): Promise<void>;
    // Existing ui.notify, unchanged.
  };

  // Run a built-in tool by name with validated arguments. Honors the same permission and approval checks as the model's calls.
  invokeTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

type PendingDialog = { requestId: string; kind: "ask" | "confirm" | "select" | string; prompt: string; options?: string[] };
type DialogAnswer = { value: string } | { cancelled: true };
```

RPC equivalents: `run_command`, `list_dialogs`, `resolve_dialog`, `invoke_tool`, each returning the same envelope as existing RPC commands.

## Compatibility

- Additive only. Existing `resolvePlanReview` and `ui.notify` stay as they are.
- Clients that never call the new methods are unaffected.
- `runCommand` must refuse commands that need an interactive TUI and say so in the error, rather than silently doing nothing.
- `invokeTool` must not bypass approval or permission checks the model's calls go through.
