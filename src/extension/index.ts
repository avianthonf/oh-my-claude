/**
 * omp extension entry: connects this omp session to the oh-my-claude daemon.
 * Inert in subagent sessions. Reach is reported honestly in `hello`.
 */

import { audit } from "../daemon/audit.ts";
import { paths, PROTOCOL_VERSION, SPAWN_TOKEN_ENV, type Capabilities, type DaemonToExt, type ExtToDaemon, type HelloFrame } from "../protocol.ts";
import { executeCommand } from "./commands.ts";
import { createLink, type Link } from "./link.ts";
import type { OmpCtx, OmpPi } from "./omp-types.ts";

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
] as const;

/** Choice ids documented in omp://extensions.md ("Plan review lifecycle"), used only when the event carries no option list. */
const DOCUMENTED_PLAN_CHOICES = ["execute", "compact", "keep", "refine", "save"];

/**
 * Choice ids from an omp option list (`options: [{ id, label, disabled? }]`, the shape omp 19.3.0 emits),
 * or from a plain string list. Returns undefined when the value is not a list at all.
 */
const choiceIds = (list: unknown): string[] | undefined => {
	if (!Array.isArray(list)) return undefined;
	const ids: string[] = [];
	for (const entry of list) {
		if (typeof entry === "string") {
			ids.push(entry);
		} else if (typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string") {
			if (!("disabled" in entry) || entry.disabled !== true) ids.push(entry.id);
		}
	}
	return ids;
};

/**
 * Normalizes a plan review (event or pending snapshot) to the `plan_review_requested` shape the daemon expects:
 * `planFilePath` becomes `planPath`, and `choices` is the list of selectable ids.
 */
const planReviewFrame = (raw: unknown): Record<string, unknown> => {
	const review = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
	const { options, choices, tiers, planFilePath, ...rest } = review;
	const ids = choiceIds(options) ?? choiceIds(choices) ?? DOCUMENTED_PLAN_CHOICES;
	return {
		...rest,
		...(planFilePath !== undefined ? { planPath: planFilePath } : {}),
		choices: ids,
		...(Array.isArray(tiers) ? { tiers } : {}),
	};
};

export default function ohMyClaudeExtension(pi: OmpPi): void {
	let ctx: OmpCtx | undefined;
	let seq = 0;
	let busy = false;
	let link: Link | undefined;
	let subagent = false;
	let attachedKey: string | undefined;
	let auditedPlanReview = false;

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
			tmuxPane,
			wrapSock,
			reach,
		};
	};

	const send = (frame: ExtToDaemon): void => {
		link?.send(frame);
	};

	const onFrame = (frame: DaemonToExt): void => {
		if (!ctx) return;
		switch (frame.t) {
			case "ping":
				send({ t: "pong" });
				return;
			case "cmd": {
				const active = ctx;
				void executeCommand(frame.cmd, pi, active).then((result) => {
					send(result.success ? { t: "res", id: frame.id, success: true, data: result.data } : { t: "res", id: frame.id, ...result });
				});
				return;
			}
			case "welcome":
				announcePendingPlanReview(ctx);
				return;
			case "attach_changed":
				announceAttached(frame.attachedChats);
				return;
		}
	};

	/** Re-emits an open plan review so a (re)connected daemon sees it. */
	const announcePendingPlanReview = (active: OmpCtx): void => {
		const pending = active.getPendingPlanReview?.();
		if (pending) emit("plan_review_requested", planReviewFrame(pending));
	};

	/**
	 * Puts attachment changes into session context without starting a turn, and shows the notice immediately:
	 * `display: true` with `nextTurn` is not rendered at once (omp://extensions.md), so the visible copy goes
	 * through `appendEntry`, while `sendMessage` keeps the model's context up to date.
	 */
	const announceAttached = (chats: string[]): void => {
		const key = chats.join(",");
		if (key === attachedKey) return;
		attachedKey = key;
		const content = `[oh-my-claude] chats attached: ${chats.join(", ") || "none"}`;
		pi.sendMessage?.({ customType: "oh-my-claude", content, display: true }, { deliverAs: "nextTurn" });
		pi.appendEntry?.("oh-my-claude", { content });
	};

	const emit = (type: string, event: unknown): void => {
		const body = typeof event === "object" && event !== null ? event : {};
		send({ t: "evt", seq: ++seq, ev: { ...body, type } });
	};

	pi.on("session_start", (_event, sessionCtx) => {
		subagent = sessionCtx.agent?.kind === "sub";
		if (subagent) return;
		ctx = sessionCtx;
		if (!link) {
			link = createLink({ getHello: hello, onFrame });
		} else {
			// Already connected in a previous session (e.g. /new): re-announce the new session.
			const h = hello();
			if (h) send({ t: "session_changed", sessionId: h.sessionId, sessionFile: h.sessionFile, cwd: h.cwd });
		}
	});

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
		busy = false;
		emit("busy", { busy: false });
		emit("agent_end", event);
	});

	for (const name of FORWARDED_EVENTS) {
		if (name === "agent_start" || name === "agent_end") continue;
		pi.on(name, (event) => {
			if (subagent) return;
			if (name === "plan_review_requested" && !auditedPlanReview) {
				// First raw event, whole object, for shape verification; same audit file the daemon writes.
				auditedPlanReview = true;
				audit(paths().audit, { op: "plan_review_requested_raw", event });
			}
			emit(name, name === "plan_review_requested" ? planReviewFrame(event) : event);
		});
	}

	pi.registerTool({
		name: "notify_claude",
		label: "Notify Claude",
		description: "Send a message to the connected Claude session through oh-my-claude.",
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
			send({ t: "to_claude", chat, text });
			return { content: [{ type: "text", text: "delivered to oh-my-claude" }] };
		},
	});
}
