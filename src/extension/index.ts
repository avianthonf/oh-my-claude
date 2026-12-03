/**
 * omp extension entry: connects this omp session to the oh-my-claude daemon.
 * Inert in subagent sessions. Reach is reported honestly in `hello`.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { audit } from "../daemon/audit.ts";
import { installLauncher } from "../wrap/launcher.ts";
import { EXTENSION_ENTRY_ENV, paths, PROTOCOL_VERSION, SPAWN_TOKEN_ENV, type Capabilities, type DaemonToExt, type ExtToDaemon, type HelloFrame, type PlanOption } from "../protocol.ts";
import { executeCommand } from "./commands.ts";
import { createLink, type Link } from "./link.ts";
import { EvtQueue } from "./evt-queue.ts";
import type { OmpCtx, OmpPi } from "./omp-types.ts";
import { codeHash } from "../version.ts";

/** Events forwarded to the daemon as `evt` frames (passthrough plus the ones we rely on). */
const FORWARDED_EVENTS = [
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_end",
	"tool_execution_start",
	"tool_execution_end",
	"plan_review_requested",
	"plan_review_resolved",
	"mode_changed",
	// omp's retry loop gave up (success false, finalError): a run fails after omp's own retries.
	"auto_retry_end",
] as const;

/** Choice ids documented in omp://extensions.md ("Plan review lifecycle"), used only when the event carries no option list. */
const DOCUMENTED_PLAN_CHOICES = ["execute", "compact", "keep", "refine", "save"];

/**
 * Plan options from an omp option list (`{ id, label, disabled? }`) or a plain string list.
 * Returns undefined when the value is not a list at all.
 */
const planOptions = (list: unknown): PlanOption[] | undefined => {
	if (!Array.isArray(list)) return undefined;
	const out: PlanOption[] = [];
	for (const entry of list) {
		if (typeof entry === "string") {
			out.push({ id: entry, label: entry });
		} else if (typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string") {
			const label = "label" in entry && typeof entry.label === "string" ? entry.label : entry.id;
			const disabled = "disabled" in entry && entry.disabled === true;
			out.push({ id: entry.id, label, ...(disabled ? { disabled: true } : {}) });
		}
	}
	return out;
};

/**
 * Normalizes a plan review (event or pending snapshot) to the `plan_review_requested` shape the daemon expects:
 * `planFilePath` becomes `planPath`, and `choices` is the list of PlanOption (`choice` answers with an id).
 */
const planReviewFrame = (raw: unknown): Record<string, unknown> => {
	const review = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
	const { options, choices, tiers, planFilePath, ...rest } = review;
	const list = planOptions(options) ?? planOptions(choices) ?? DOCUMENTED_PLAN_CHOICES.map((id) => ({ id, label: id }));
	return {
		...rest,
		...(planFilePath !== undefined ? { planPath: planFilePath } : {}),
		choices: list,
		...(Array.isArray(tiers) ? { tiers } : {}),
	};
};

/** A turn ends unless the event marks an intermediate agent_end with `isTerminal: false`. */
export const endsTurn = (event: unknown): boolean =>
	!(typeof event === "object" && event !== null && "isTerminal" in event && event.isTerminal === false);

/** Bound on events buffered while the daemon link is down. */
const EVT_QUEUE_MAX = 2000;

/**
 * Keeps the in-flight `ask` tool calls: a start event for tool `ask` is remembered by toolCallId, and its end event
 * forgets it. Other tools are ignored.
 */
export const trackAsk = (open: Map<string, unknown>, name: string, event: unknown): void => {
	if (typeof event !== "object" || event === null || !("toolCallId" in event)) return;
	const id = event.toolCallId;
	if (typeof id !== "string") return;
	if (name === "tool_execution_end") open.delete(id);
	else if (name === "tool_execution_start" && "toolName" in event && event.toolName === "ask") open.set(id, event);
};

/** Process-wide marker set by the first loaded copy of this extension. */
export const EXTENSION_LOADED = Symbol.for("oh-my-claude.extension.loaded");

export default function ohMyClaudeExtension(pi: OmpPi): void {
	// omp initializes each extension factory once at `omp plugin install` (validation) and on every load,
	// so this puts `oh-my-claude` on PATH right after install. Idempotent; a foreign file is left alone.
	try {
		// bun test sets NODE_ENV=test; unit tests must not write the user's ~/.local/bin.
		if (process.env.NODE_ENV !== "test") installLauncher();
	} catch {
		// Non-fatal: the plugin itself still works without the launcher on PATH.
	}
	// The daemon's `-e` and the installed plugin can both load this file in one omp process. A daemon-spawned
	// omp names the copy it passed in OMC_EXTENSION_ENTRY, so its own code runs; other copies stay inert.
	const preferred = process.env[EXTENSION_ENTRY_ENV];
	if (preferred && realpathSync(preferred) !== realpathSync(fileURLToPath(import.meta.url))) return;
	// Otherwise the first load wins.
	const g = globalThis as Record<symbol, unknown>;
	if (g[EXTENSION_LOADED]) return;
	g[EXTENSION_LOADED] = true;
	const loadedCode = codeHash();
	let ctx: OmpCtx | undefined;
	let seq = 0;
	let busy = false;
	let link: Link | undefined;
	let subagent = false;
	let attachedKey: string | undefined;
	let auditedPlanReview = false;
	let toolRegistered = false;
	/** In-flight `ask` tool calls (toolCallId -> the start event forwarded), re-announced after a daemon reconnect. */
	const openAsks = new Map<string, unknown>();

	/** Capabilities that are absent in this omp build; reported in `hello.reach.notes`, never called blind. */
	const missingCapabilities = (active: OmpCtx): string[] => {
		const absent: Array<[string, boolean]> = [
			["sessionId (sessionManager.getSessionId)", typeof active.sessionManager.getSessionId === "function"],
			["sessionFile (sessionManager.getSessionFile)", typeof active.sessionManager.getSessionFile === "function"],
			["compact", typeof active.compact === "function"],
			["setModel", typeof pi.setModel === "function"],
			["setThinkingLevel", typeof pi.setThinkingLevel === "function"],
			["getCommands", typeof pi.getCommands === "function"],
			["appendEntry", typeof pi.appendEntry === "function"],
			["sessionModes", active.sessionModes !== undefined],
			["openPlanReview", typeof active.openPlanReview === "function"],
			["getPendingPlanReview", typeof active.getPendingPlanReview === "function"],
		];
		return absent.filter(([, present]) => !present).map(([name]) => `unsupported in this omp build: ${name}`);
	};

	const hello = (): HelloFrame | undefined => {
		if (!ctx) return undefined;
		const tmuxPane = process.env.TMUX_PANE;
		// `$TMUX` is "<socket path>,<server pid>,<session index>"; a -L/-S server is not the default one.
		const tmuxSocket = process.env.TMUX?.split(",")[0] || undefined;
		const wrapSock = process.env.OMC_WRAP_SOCK || undefined;
		// Wrapper > multiplexer > unsupported, per the capability ladder in protocol.ts.
		const controlReach: Capabilities["screen"] = wrapSock ? "wrapper" : tmuxPane ? "multiplexer" : "unsupported";
		const reach: Partial<Capabilities> = {
			kind: "live",
			prompt: "native",
			planReview: "native",
			runCommand: controlReach,
			dialogs: controlReach,
			invokeTool: "unsupported",
			screen: controlReach,
			subagents: "viaAgent",
			notes: missingCapabilities(ctx),
		};
		return {
			t: "hello",
			proto: PROTOCOL_VERSION,
			pid: process.pid,
			sessionId: ctx.sessionManager.getSessionId?.() ?? `omp-pid-${process.pid}`,
			sessionFile: ctx.sessionManager.getSessionFile?.() ?? undefined,
			cwd: ctx.cwd,
			spawnedBy: process.env[SPAWN_TOKEN_ENV] || undefined,
			codeHash: loadedCode,
			tmuxPane,
			tmuxSocket,
			wrapSock,
			reach,
			proc: {
				ppid: process.ppid,
				argv: process.argv,
				env: Object.fromEntries(
					Object.entries(process.env).filter(([k, v]) => v !== undefined && /^(OMC_|BUN_|PI_|OMP_|TMUX)/.test(k)),
				) as Record<string, string>,
			},
		};
	};

	const queue = new EvtQueue<ExtToDaemon>(EVT_QUEUE_MAX);
	const send = (frame: ExtToDaemon): void => {
		if (frame.t === "evt" && !link?.connected()) {
			queue.push(frame);
			return;
		}
		link?.send(frame);
	};
	/** Sends events buffered while the link was down, reporting how many were dropped first. */
	const flushQueued = (): void => {
		const { items, dropped } = queue.drain();
		if (dropped > 0) link?.send({ t: "evt", seq: ++seq, ev: { type: "dropped", n: dropped } });
		for (const frame of items) link?.send(frame);
	};

	const onFrame = (frame: DaemonToExt): void => {
		if (!ctx) return;
		switch (frame.t) {
			case "ping":
				send({ t: "pong" });
				return;
			case "cmd": {
				const active = ctx;
				void executeCommand(frame.cmd, pi, active, () => busy).then((result) => {
					send(result.success ? { t: "res", id: frame.id, success: true, data: result.data } : { t: "res", id: frame.id, ...result });
				});
				return;
			}
			case "welcome":
				// A (re)loaded extension learns who is attached without re-logging it, so later diffs are right.
				attachedKey ??= frame.attachedChats.join(",");
				flushQueued();
				// Re-announce the turn state so a restarted daemon sees a turn that began before it attached.
				emit("busy", { busy });
				announcePendingPlanReview(ctx);
				for (const start of openAsks.values()) emit("tool_execution_start", start);
				return;
			case "attach_changed":
				announceAttached(frame.attachedChats);
				return;
			case "rejected":
				// Another omp holds this session; stay inert (no reconnect) rather than fight over the binding.
				audit(paths().audit, { op: "ext_inert", pid: process.pid, reason: frame.reason });
				link?.close();
				return;
		}
	};

	/** Re-emits an open plan review so a (re)connected daemon sees it. */
	const announcePendingPlanReview = (active: OmpCtx): void => {
		const pending = active.getPendingPlanReview?.();
		if (pending) emit("plan_review_requested", planReviewFrame(pending));
	};

	/**
	 * Puts attachment changes into session context without starting a turn (`nextTurn`, not drawn), and shows each
	 * attach/detach as a display-only persisted row (`excludeFromContext`), so `--resume` shows it too.
	 */
	const announceAttached = (chats: string[]): void => {
		const key = chats.join(",");
		if (key === attachedKey) return;
		const before = attachedKey ? attachedKey.split(",") : [];
		attachedKey = key;
		const content = `[oh-my-claude] chats attached: ${chats.join(", ") || "none"}`;
		pi.sendMessage?.({ customType: "oh-my-claude", content, display: false }, { deliverAs: "nextTurn" });
		const changes = [
			...chats.filter((c) => !before.includes(c)).map((c) => `Claude (chat ${c}) attached`),
			...before.filter((c) => !chats.includes(c)).map((c) => `Claude (chat ${c}) detached`),
		];
		for (const text of changes) pi.sendMessage?.({ customType: "oh-my-claude", content: text, display: true, excludeFromContext: true });
	};

	const emit = (type: string, event: unknown): void => {
		const body = typeof event === "object" && event !== null ? event : {};
		send({ t: "evt", seq: ++seq, ev: { ...body, type } });
	};

	/** Registered once, in the main session only, so subagent sessions never see the tool. */
	const registerNotifyTool = (): void => {
		pi.registerTool({
			name: "notify_claude",
			label: "Notify Claude",
			description:
				"Message the Claude chat(s) controlling this session (see the latest '[oh-my-claude] chats attached' notice). Use it to ask Claude a question, report a blocker, or flag a decision that needs Claude's or the user's input. Claude reads it on its next turn; it can't reply instantly. Omit chat to reach all attached chats.",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string", description: "Message for Claude." },
					chat: { type: "string", description: "Optional chat id to target." },
				},
				required: ["text"],
			},
			async execute(_toolCallId, params) {
				const text = typeof params.text === "string" ? params.text : "";
				const chat = typeof params.chat === "string" ? params.chat : undefined;
				if (!link?.connected()) throw new Error("oh-my-claude daemon is not connected; the message was not sent");
				send({ t: "to_claude", chat, text });
				return { content: [{ type: "text", text: "sent to oh-my-claude" }] };
			},
		});
	};

	pi.on("session_start", (_event, sessionCtx) => {
		subagent = sessionCtx.agent?.kind === "sub";
		if (subagent) return;
		ctx = sessionCtx;
		if (!toolRegistered) {
			toolRegistered = true;
			registerNotifyTool();
		}
		if (!link) {
			link = createLink({ getHello: hello, onFrame });
		} else {
			// Already connected in a previous session (e.g. /new): re-announce the new session.
			const h = hello();
			if (h) send({ t: "session_changed", sessionId: h.sessionId, sessionFile: h.sessionFile, cwd: h.cwd });
		}
	});

	// omp 19.3 keeps the extension loaded across /new, resume, plan execute (fresh context) and fork, and fires
	// session_switch / session_branch for them instead of session_start: re-announce the new session id.
	for (const event of ["session_switch", "session_branch"]) {
		pi.on(event, (_event, sessionCtx) => {
			if (subagent || !link) return;
			ctx = sessionCtx;
			const h = hello();
			if (h) send({ t: "session_changed", sessionId: h.sessionId, sessionFile: h.sessionFile, cwd: h.cwd });
		});
	}

	pi.on("session_shutdown", () => {
		if (subagent) return;
		link?.close();
		link = undefined;
		ctx = undefined;
		busy = false;
	});

	pi.on("agent_start", (event) => {
		if (subagent) return;
		if (!busy) {
			busy = true;
			emit("busy", { busy: true });
		}
		emit("agent_start", event);
	});

	pi.on("agent_end", (event) => {
		if (subagent) return;
		if (endsTurn(event)) {
			busy = false;
			emit("busy", { busy: false });
		}
		emit("agent_end", event);
	});

	for (const name of FORWARDED_EVENTS) {
		if (name === "agent_start" || name === "agent_end") continue;
		pi.on(name, (event) => {
			if (subagent) return;
			trackAsk(openAsks, name, event);
			if (name === "plan_review_requested" && !auditedPlanReview) {
				// First raw event, whole object, for shape verification; same audit file the daemon writes.
				auditedPlanReview = true;
				audit(paths().audit, { op: "plan_review_requested_raw", event });
			}
			emit(name, name === "plan_review_requested" ? planReviewFrame(event) : event);
		});
	}
}
