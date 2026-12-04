import { EXTRA_TOOLS, DEFAULT_TOOLS } from "../mcp/tools.ts";
import { defaultDeps, type RemoteCall, type RemoteStatus } from "../remote-cli/commands.ts";
import { connectorURL } from "../remote-cli/fixes.ts";
import type { SetupContext, SetupStep, StepOutcome } from "./wizard.ts";

/** Server name used for `claude mcp add` and in Claude Code permission rules. */
const SERVER = "oh-my-claude";

export interface ClaudeAiDeps {
	call: RemoteCall;
}

/** Tool names the wizard tells the user to always allow (SPEC §4.3 default tools). */
const ALWAYS_ALLOW: readonly string[] = DEFAULT_TOOLS;
/** Tool names that need per-tool approval (SPEC §4.3 extra tools). */
const NEEDS_APPROVAL: readonly string[] = EXTRA_TOOLS;

/** Claude Code permission rule for one tool: `mcp__<server>__<tool>`. [UNVERIFIED] naming not checked against a live Claude Code. */
function claudeCodeRule(tool: string): string {
	return `mcp__${SERVER}__${tool}`;
}

/** Text for Claude Code registration and permissions. Shared by the setup step and `install-claude-code`. */
export function claudeCodeLines(): string[] {
	return [
		"Claude Code on the same machine as omp:",
		`  claude mcp add ${SERVER} -- ${SERVER} mcp`,
		"",
		"Claude Code on another machine (same tailnet; no Bun needed). [UNVERIFIED: remote path, SPEC §2 item 7; verify on a second device]",
		"  1. on the Claude Code machine: install omp and this plugin (`omp plugin install github:avianthonf/oh-my-claude`), then run `oh-my-claude setup` (only the PATH and sidecar steps apply there)",
		"  2. on the omp machine: `oh-my-claude remote token` (shown once; copy it)",
		"  3. on the omp machine: add the Claude Code machine's Tailscale login to \"tailnetUsers\" in ~/.omp/oh-my-claude/remote.json",
		"  4. on the Claude Code machine: claude mcp add oh-my-claude -e OMC_TOKEN=<token> -- oh-my-claude mcp --remote oh-my-claude",
		"",
		"Claude Code permissions (~/.claude/settings.json): allow the default tools, every other tool keeps prompting:",
		`  { "permissions": { "allow": [${ALWAYS_ALLOW.map(t => JSON.stringify(claudeCodeRule(t))).join(", ")}] } }`,
		`  needs approval (not in allow): ${NEEDS_APPROVAL.join(", ")}`,
	];
}

/** claude.ai connector form and per-tool approvals, given the public connector URL. */
function claudeAiLines(url: string): string[] {
	return [
		`connector URL: ${url}`,
		"",
		"On claude.ai in a browser (connectors can't be added from the phone app): Settings → Connectors → Add custom connector.",
		"  Authentication      Sign in now",
		"  OAuth client        Register automatically",
		"  Request headers     leave empty",
		"  Transport           Streamable HTTP",
		"  warning: do NOT choose the recommended \"Use Claude's published identity\"; oh-my-claude doesn't support it yet.",
		"Click Connect, enter the pairing code from `oh-my-claude remote pair`, keep all permissions, click Authorize.",
		"Then start a new chat so the tools load.",
		"",
		`Tool approvals (Customize → Connectors → ${SERVER}):`,
		`  Always allow:    ${ALWAYS_ALLOW.join(", ")}`,
		`  Needs approval:  ${NEEDS_APPROVAL.join(", ")}`,
		"",
		"Keep an omp window open while using the connector.",
	];
}

/** Prints the claude.ai connector form. Needs the remote step done (sidecar ready) to know the URL. */
export function claudeAiStep(deps: Partial<ClaudeAiDeps> = {}): SetupStep {
	const call = deps.call ?? defaultDeps("").call;
	return {
		id: "claude-ai-connector",
		title: "Add the connector on claude.ai",
		async isDone() {
			return null;
		},
		async run(ctx: SetupContext): Promise<StepOutcome> {
			let status: RemoteStatus;
			try {
				status = (await call("status")) as RemoteStatus;
			} catch (err) {
				return { status: "failed", message: `could not read remote status: ${(err as Error).message}` };
			}
			const url = status.sidecar.state === "ready" ? status.sidecar.url : undefined;
			if (!url) {
				return { status: "skipped", reason: "remote is not ready; finish the remote step first (`oh-my-claude remote setup`)" };
			}
			for (const line of claudeAiLines(connectorURL(url))) ctx.print(line);
			return { status: "done" };
		},
	};
}

/** Prints the Claude Code registration and permission snippets. Nothing to change, so it asks nothing. */
export function claudeCodeStep(): SetupStep {
	return {
		id: "claude-code",
		title: "Connect Claude Code (optional)",
		async isDone() {
			return null;
		},
		async run(ctx: SetupContext): Promise<StepOutcome> {
			for (const line of claudeCodeLines()) ctx.print(line);
			return { status: "done" };
		},
	};
}
