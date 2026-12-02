/** Executes daemon-issued commands (RpcCommand | XCommand) against the omp session. */

import { readFile } from "node:fs/promises";
import type { Command } from "../protocol.ts";
import type { OmpCtx, OmpPi } from "./omp-types.ts";

export type CommandResult =
	| { success: true; data?: unknown }
	| { success: false; error: string; unsupported?: boolean };

/** Every discriminator this executor implements (protocol.ts `Command` members plus the catch-all ones below). */
type KnownType =
	| "prompt" | "steer" | "follow_up" | "abort" | "abort_and_prompt" | "get_state" | "get_entries"
	| "set_model" | "set_thinking_level" | "compact" | "get_subagents" | "get_subagent_messages"
	| "steer_subagent" | "cancel_subagent" | "get_available_commands" | "bash"
	| "x_deliver" | "x_plan_resolve" | "x_mode_set" | "x_mode_get" | "x_run_command"
	| "x_set_editor_text" | "x_notice" | "x_shutdown" | "x_screen"
	| "x_open_plan_review" | "x_queue_snapshot";

const unsupported = (error: string): CommandResult => ({ success: false, error, unsupported: true });
const fail = (error: unknown): CommandResult => ({
	success: false,
	error: error instanceof Error ? error.message : String(error),
});

/** omp exposes no extension API for the subagent registry; stated explicitly rather than faked. */
const SUBAGENT_UNSUPPORTED = "subagent control is not reachable from the omp extension API (upstream pending)";

export async function executeCommand(input: Command, pi: OmpPi, ctx: OmpCtx): Promise<CommandResult> {
	// The Command union keeps a catch-all `{ type: string }` member that hides field types; narrow to known variants.
	// `abort_and_restore_queue` is absent from protocol.ts `Command`; it reaches the catch-all member.
	const cmd = input as Extract<Command, { type: KnownType }> | { type: "abort_and_restore_queue" };
	try {
		switch (cmd.type) {
			case "prompt":
				pi.sendUserMessage(cmd.message, cmd.streamingBehavior === "steer" ? { deliverAs: "steer" } : undefined);
				return { success: true };
			case "steer":
				pi.sendUserMessage(cmd.message, { deliverAs: "steer" });
				return { success: true };
			case "follow_up":
				pi.sendUserMessage(cmd.message, { deliverAs: "followUp" });
				return { success: true };
			case "abort":
				ctx.abort();
				return { success: true };
			case "abort_and_prompt":
				ctx.abort();
				pi.sendUserMessage(cmd.message);
				return { success: true };
			case "x_deliver":
				if (cmd.mode === "prompt") pi.sendUserMessage(cmd.message);
				else pi.sendUserMessage(cmd.message, { deliverAs: cmd.mode === "follow_up" ? "followUp" : cmd.mode });
				return { success: true };
			case "get_state":
				return {
					success: true,
					data: {
						isIdle: ctx.isIdle(),
						hasPendingMessages: ctx.hasPendingMessages(),
						mode: ctx.mode,
						cwd: ctx.cwd,
						sessionId: ctx.sessionManager.getSessionId?.() ?? null,
						sessionFile: ctx.sessionManager.getSessionFile?.() ?? null,
						model: ctx.model ?? null,
						contextUsage: ctx.getContextUsage?.() ?? null,
					},
				};
			case "get_entries": {
				const file = ctx.sessionManager.getSessionFile?.();
				if (!file) return unsupported("session file is not available in this session");
				const lines = (await readFile(file, "utf8")).split("\n").filter((l) => l.trim());
				const entries = lines.map((l) => JSON.parse(l) as unknown);
				if (!cmd.since) return { success: true, data: { entries } };
				const since = cmd.since;
				const at = entries.findIndex((e) => typeof e === "object" && e !== null && "id" in e && e.id === since);
				if (at < 0) return fail(`entry ${since} not found`);
				return { success: true, data: { entries: entries.slice(at + 1) } };
			}
			case "set_model":
				if (!pi.setModel) return unsupported("setModel is not exposed by this omp build");
				pi.setModel(`${cmd.provider}/${cmd.modelId}`);
				if (cmd.thinkingLevel) pi.setThinkingLevel?.(cmd.thinkingLevel);
				return { success: true };
			case "set_thinking_level":
				if (!pi.setThinkingLevel) return unsupported("setThinkingLevel is not exposed by this omp build");
				pi.setThinkingLevel(cmd.level);
				return { success: true };
			case "compact":
				if (!ctx.compact) return unsupported("compact is not exposed by this omp build");
				await ctx.compact(cmd.customInstructions);
				return { success: true };
			case "get_subagents":
			case "get_subagent_messages":
			case "steer_subagent":
			case "cancel_subagent":
				return unsupported(SUBAGENT_UNSUPPORTED);
			case "get_available_commands":
				if (!pi.getCommands) return unsupported("getCommands is not exposed by this omp build");
				return { success: true, data: { commands: pi.getCommands() } };
			case "bash": {
				const proc = Bun.spawn(["sh", "-c", cmd.command], { cwd: ctx.cwd, stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr, code] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				return { success: true, data: { stdout, stderr, exitCode: code } };
			}
			case "x_plan_resolve": {
				const input = cmd.choice === "refine" ? { feedback: cmd.feedback ?? "" } : cmd.role ? { role: cmd.role } : undefined;
				const ok = await ctx.resolvePlanReview(cmd.reviewId, cmd.choice, input);
				return ok ? { success: true } : fail("plan review is not open or choice is unavailable");
			}
			case "x_mode_set":
				if (!ctx.sessionModes) return unsupported("mode control needs the interactive TUI");
				return { success: true, data: await ctx.sessionModes.set(cmd) };
			case "x_mode_get":
				if (!ctx.sessionModes) return unsupported("mode control needs the interactive TUI");
				return { success: true, data: ctx.sessionModes.getState() };
			case "x_run_command":
				return unsupported("omp exposes no API to run built-in slash commands; the daemon routes this via PTY/tmux");
			case "x_set_editor_text":
				ctx.ui.setEditorText(cmd.text);
				return { success: true };
			case "x_notice":
				ctx.ui.notify(cmd.text, "info");
				return { success: true };
			case "x_shutdown":
				ctx.shutdown();
				return { success: true };
			case "x_screen":
				return unsupported("screen capture is handled by the daemon (PTY or tmux)");
			case "x_open_plan_review": {
				if (!ctx.openPlanReview) return unsupported("openPlanReview is not exposed by this omp build");
				const opened = await ctx.openPlanReview();
				return opened ? { success: true } : fail("no plan review awaits an answer");
			}
			case "abort_and_restore_queue":
				// Restoring the queue needs its contents, which omp does not expose; aborting alone would drop them.
				return unsupported("omp exposes no queue contents API, so queued messages cannot be restored after abort");
			case "x_queue_snapshot":
				// omp exposes only hasPendingMessages(); queue contents are not reachable from extensions.
				return unsupported("omp exposes no queue contents API (only hasPendingMessages); upstream issue needed");
		}
		return unsupported(`command ${input.type} is not implemented by the omp extension`);
	} catch (error) {
		return fail(error);
	}
}
