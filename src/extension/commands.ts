/** Executes daemon-issued commands (RpcCommand | XCommand) against the omp session. */

import { open, stat } from "node:fs/promises";
import type { Command, RawCommand } from "../protocol.ts";
import type { OmpCtx, OmpPi } from "./omp-types.ts";

export type CommandResult =
	| { success: true; data?: unknown }
	| { success: false; error: string; unsupported?: boolean };

/** Every discriminator this executor implements (protocol.ts `Command` members plus the catch-all ones below). */
type KnownType =
	| "prompt" | "steer" | "follow_up" | "abort" | "abort_and_prompt" | "get_state" | "get_entries"
	| "set_model" | "set_thinking_level" | "compact" | "get_subagents" | "get_subagent_messages"
	| "steer_subagent" | "cancel_subagent" | "get_available_commands" | "abort_and_restore_queue"
	| "x_deliver" | "x_plan_resolve" | "x_mode_set" | "x_mode_get" | "x_run_command"
	| "x_set_editor_text" | "x_notice" | "x_log" | "x_shutdown" | "x_screen"
	| "x_open_plan_review" | "x_queue_snapshot";

const unsupported = (error: string): CommandResult => ({ success: false, error, unsupported: true });
const fail = (error: unknown): CommandResult => ({
	success: false,
	error: error instanceof Error ? error.message : String(error),
});

/** omp exposes no extension API for the subagent registry; stated explicitly rather than faked. */
const SUBAGENT_UNSUPPORTED = "subagent control is not reachable from the omp extension API (upstream pending)";

/** Idle wait after an abort before a replacement prompt is sent. */
const IDLE_POLL_MS = 50;
const IDLE_TIMEOUT_MS = 5_000;
const waitIdle = async (ctx: OmpCtx): Promise<void> => {
	const deadline = Date.now() + IDLE_TIMEOUT_MS;
	while (!ctx.isIdle()) {
		if (Date.now() >= deadline) throw new Error("agent did not become idle within 5s after abort");
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, IDLE_POLL_MS);
		await promise;
	}
};

/** Per-file read cursor: a poll parses only the bytes appended since the previous one. */
interface Cursor {
	ino: number;
	offset: number;
	pending: Buffer;
	entries: unknown[];
}
const cursors = new Map<string, Cursor>();

/** One JSONL line as an entry; blank, non-JSON, and the fixed-width `title` slot yield undefined. */
const parseLine = (line: string): unknown => {
	if (!line.trim()) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof value === "object" && value !== null && "type" in value && value.type === "title") return undefined;
	return value;
};

/**
 * Entries of a session file, read incrementally (omp://session.md). A trailing partial line is held until its
 * newline arrives. The cursor resets when the file shrinks or its inode changes.
 */
export async function readSessionEntries(file: string): Promise<unknown[]> {
	const st = await stat(file);
	let cur = cursors.get(file);
	if (!cur || cur.ino !== st.ino || st.size < cur.offset) {
		cur = { ino: st.ino, offset: 0, pending: Buffer.alloc(0), entries: [] };
		cursors.set(file, cur);
	}
	if (st.size > cur.offset) {
		const handle = await open(file, "r");
		let chunk: Buffer;
		try {
			chunk = Buffer.alloc(st.size - cur.offset);
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, cur.offset);
			chunk = chunk.subarray(0, bytesRead);
		} finally {
			await handle.close();
		}
		cur.offset += chunk.length;
		const buf = Buffer.concat([cur.pending, chunk]);
		const last = buf.lastIndexOf(0x0a);
		cur.pending = buf.subarray(last + 1);
		if (last >= 0) {
			for (const line of buf.subarray(0, last).toString("utf8").split("\n")) {
				const entry = parseLine(line);
				if (entry !== undefined) cur.entries.push(entry);
			}
		}
	}
	return cur.entries;
}

export async function executeCommand(input: Command | RawCommand, pi: OmpPi, ctx: OmpCtx, agentBusy: () => boolean): Promise<CommandResult> {
	// The Command union keeps a catch-all `{ type: string }` member that hides field types; narrow to the known variants.
	const cmd = input as Extract<Command, { type: KnownType }>;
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
				await waitIdle(ctx);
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
						isIdle: !agentBusy(),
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
				const entries = await readSessionEntries(file);
				if (!cmd.since) return { success: true, data: { entries } };
				const since = cmd.since;
				const at = entries.findIndex((e) => typeof e === "object" && e !== null && "id" in e && e.id === since);
				if (at < 0) return fail(`entry ${since} not found`);
				return { success: true, data: { entries: entries.slice(at + 1) } };
			}
			case "set_model":
				if (!pi.setModel || !ctx.modelRegistry) return unsupported("setModel is not exposed by this omp build");
				{
					const model = ctx.modelRegistry.find(cmd.provider, cmd.modelId);
					if (!model) return fail(`unknown model ${cmd.provider}/${cmd.modelId}`);
					if (!(await pi.setModel(model))) return fail(`no API key for ${cmd.provider}/${cmd.modelId}`);
				}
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
			case "x_log":
				// Drawn and persisted, never sent to the model (omp: excludeFromContext on custom_message).
				if (!pi.sendMessage) return unsupported("sendMessage is not exposed by this omp build");
				pi.sendMessage({ customType: "oh-my-claude", content: cmd.text, display: true, excludeFromContext: true });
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
