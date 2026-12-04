import { daemonCall, enableAndWait, type RemoteCall, type RemoteStatus } from "../remote-cli/commands.ts";
import { connectorURL } from "../remote-cli/fixes.ts";
import type { SetupStep, StepOutcome } from "./wizard.ts";

export interface RemoteStepDeps {
	/** One `remote` daemon action; defaults to the CLI-role daemon connection. */
	call: RemoteCall;
	sleep: (ms: number) => Promise<void>;
	/** Max wait for the sidecar to reach ready/error. */
	setupTimeoutMs: number;
}

const FUNNEL_CONFIRM =
	"Enable remote access through Tailscale Funnel? It exposes an OAuth-protected /mcp endpoint at a stable *.ts.net URL.";
const ADMIN_FIX = "fix the above in the Tailscale admin console, then rerun oh-my-claude setup";

/** SPEC §7 step 4: enables remote access and waits until the sidecar serves the connector URL. */
export function remoteStep(deps: Partial<RemoteStepDeps> = {}): SetupStep {
	const call = deps.call ?? daemonCall();
	return {
		id: "remote",
		title: "Enable remote access (Tailscale Funnel)",
		required: true,
		async isDone() {
			const s = (await call("status")) as RemoteStatus;
			if (!s.enabled || s.sidecar.state !== "ready" || !s.sidecar.url) return null;
			return `remote access enabled; connector URL ${connectorURL(s.sidecar.url)}`;
		},
		async run(ctx): Promise<StepOutcome> {
			const before = (await call("status")) as RemoteStatus;
			if (!before.enabled && !(await ctx.confirm(FUNNEL_CONFIRM, true))) {
				return { status: "skipped", reason: "remote access not enabled" };
			}
			if (ctx.dryRun) return { status: "skipped", reason: "dry run: would enable remote access and wait for the sidecar" };

			const status = await enableAndWait({ call, print: ctx.print, sleep: deps.sleep, timeoutMs: deps.setupTimeoutMs });
			if (!before.enabled) ctx.changed("enabled remote access through Tailscale Funnel");
			if (!status) return { status: "failed", message: "timed out waiting for the sidecar; run `oh-my-claude remote status`" };
			if (status.sidecar.state === "ready") return { status: "done" };

			const err = status.sidecar.error;
			if (err?.code === "https_disabled" || err?.code === "funnel_not_allowed") return { status: "failed", message: ADMIN_FIX };
			return { status: "failed", message: err?.message ?? "sidecar failed; run `oh-my-claude remote status`" };
		},
	};
}

/** SPEC §7 step 5: issues a one-time pairing code for the claude.ai connector. */
export function pairStep(deps: Partial<Pick<RemoteStepDeps, "call">> = {}): SetupStep {
	const call = deps.call ?? daemonCall();
	return {
		id: "pair",
		title: "Pair a claude.ai connector",
		async isDone() {
			const s = (await call("status")) as RemoteStatus;
			return (s.connectors ?? 0) > 0 ? `${s.connectors} claude.ai connector(s) already authorized` : null;
		},
		async run(ctx): Promise<StepOutcome> {
			if (ctx.dryRun) return { status: "skipped", reason: "dry run: would create a pairing code" };
			const p = (await call("pair")) as { code: string; expiresAt: string };
			ctx.changed("created a one-time pairing code");
			ctx.print(`pairing code: ${p.code}`);
			ctx.print(`expires: ${p.expiresAt} (one use; 5 failed attempts lock pairing for 15 min)`);
			ctx.print("enter this code on the page claude.ai opens after you click Connect");
			return { status: "done" };
		},
	};
}
