import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ClientOp, type Envelope, type InboxItem, MAX_WAIT_MS } from "../protocol.ts";
import type { CallFn } from "./daemon-client.ts";

/** Transport-agnostic tool layer: each tool maps 1:1 to a daemon client op. Reused by any MCP transport. */

const chat = z
	.string()
	.min(1)
	.describe(
		"Your conversation's stable handle. Pick one short name at the start of a conversation (e.g. a topic slug) and pass the SAME value on every call. Other chats see it in attachedChats.",
	);
const sessionId = z.string().min(1).describe("Session id from sessions.list. Prefix match is accepted if unique.");

interface ToolDef {
	name: string;
	title: string;
	op: ClientOp;
	description: string;
	shape: z.ZodRawShape;
	annotations: ToolAnnotations;
	/** Args the tool always sends, merged over the caller's; lets one daemon op back several tools. */
	fixedArgs?: Record<string, unknown>;
}

/** Builds the annotation set every tool carries; open-world is always false (the daemon is local). */
function annotate(title: string, opts: { readOnly?: boolean; destructive?: boolean; idempotent?: boolean } = {}): ToolAnnotations {
	return {
		title,
		readOnlyHint: opts.readOnly ?? false,
		destructiveHint: opts.destructive ?? false,
		idempotentHint: opts.idempotent ?? opts.readOnly ?? false,
		openWorldHint: false,
	};
}

const tools: ToolDef[] = [
	{
		name: "sessions",
		title: "Sessions",
		op: "sessions",
		description: [
			"Find and manage omp sessions. Start here.",
			"- list {limit?, cursor?}: live sessions plus the 10 most recent stored ones. Pass nextCursor back as cursor for older stored sessions; limit (1-100) sets the page size. Call it first in a conversation.",
			"- open {cwd, resume?, model?, plan?}: start a new omp in any folder. Its mode follows the user's omp config; plan=true/false forces plan mode on/off.",
			"- attach/detach: join or leave a session. Any session-scoped call attaches implicitly.",
			"- rename.",
			"If attachedChats lists another chat, someone else is also driving this session. Coordinate with the user before acting.",
		].join("\n"),
		shape: {
			chat,
			action: z.enum(["list", "open", "attach", "detach", "rename"]),
			sessionId: sessionId.optional(),
			cwd: z.string().optional().describe("Required for open."),
			resume: z.string().optional(),
			model: z.string().optional().describe('"provider/modelId"; split on the first "/".'),
			plan: z.boolean().optional(),
			limit: z.number().int().min(1).max(100).optional().describe("Stored sessions per page for list; default 10."),
			cursor: z.number().int().nonnegative().optional().describe("nextCursor from a previous list call."),
			name: z.string().optional().describe("Required for rename."),
		},
		annotations: annotate("Sessions"),
	},
	{
		name: "message",
		title: "Message omp",
		op: "message",
		description: [
			"Use message/status to talk to omp like a colleague. Prefer this over every other tool. Use control/exec/agents/etc. only when the user asks or the conversation can't do it.",
			"- Sends text as omp's user and waits up to 45 s. Returns {runId, state, reply?}. If state is still running, call status with that runId.",
			"- If omp is asking a question (state waiting), your text answers it.",
			"- If omp is waiting on a plan review: text requests changes; approve:true approves (how: keep (default), compact or execute).",
			"- mode (optional): prompt (default; starts a turn), steer (redirect the current turn), follow_up (run after it), aside (a note seen at the next step).",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			text: z.string().min(1).optional().describe("Required unless approve is true."),
			approve: z.boolean().optional().describe("Only while a plan review is pending."),
			how: z.enum(["keep", "compact", "execute"]).optional().describe("With approve; default keep."),
			mode: z.enum(["prompt", "steer", "follow_up", "aside"]).optional(),
		},
		annotations: annotate("Message omp"),
	},
	{
		name: "status",
		title: "Session status",
		op: "status",
		description: [
			"Part of the conversation with omp (see message): the reply to your last message, or what omp is doing.",
			"- state: running, waiting (omp needs an answer; howToAnswer says what it asks and how to answer), completed (reply is omp's final message, subagentNote lists subagent outcomes), or failed (stop waiting; tell the user).",
			"- Pass the runId from message: a reply is returned only if it ends that run. stale:true means no activity for 2 minutes.",
			"- Without runId: if the current run has no reply, lastCompleted gives the latest finished reply and who started it (a chat id, or window = typed in omp).",
			"- wait_ms (max 45000) long-polls while running. omp background jobs are not tracked here.",
			"- If the session continued under a new id (plan execute, fork, /new), the old id still works and the result names it in continuedIn.",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			runId: z.number().int().nonnegative().optional(),
			wait_ms: z.number().int().nonnegative().max(MAX_WAIT_MS).optional(),
		},
		annotations: annotate("Session status", { readOnly: true }),
	},
	{
		name: "control",
		title: "Control session",
		op: "control",
		description: [
			"Operate a session's controls: abort, model, thinking, mode {plan|vibe|goal|loop}, compact, command (any slash command), screen (current rendered TUI), settings {get?, set?}.",
			"- command is delivered natively, by typed keys via wrapper/tmux/PTY, or as 'assisted' (a human must press Enter). The result says which.",
			"- Use screen when events don't explain what the session is waiting for.",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			action: z.enum(["abort", "abort_and_prompt", "model", "thinking", "mode", "compact", "command", "screen", "settings"]),
			text: z.string().optional().describe("Prompt text for abort_and_prompt; slash command text for command."),
			model: z.string().optional().describe('"provider/modelId" for model; split on the first "/".'),
			thinkingLevel: z.string().optional(),
			level: z.string().optional().describe("Thinking level for thinking."),
			mode: z.enum(["plan", "vibe", "goal", "loop"]).optional(),
			modeAction: z.string().optional().describe("Action for mode, e.g. enter or exit."),
			objective: z.string().optional(),
			instructions: z.string().optional().describe("Custom instructions for compact."),
			settings: z.record(z.string(), z.unknown()).optional().describe("Settings get/set payload."),
		},
		annotations: annotate("Control session", { destructive: true }),
	},
	{
		name: "events",
		title: "Read events",
		op: "events",
		description: [
			"Read what a session did since your last call: assistant text, tool calls, results, errors, and pendingUi (plan reviews and dialogs awaiting you).",
			"- Omit cursor to continue from where this chat left off. Pass a cursor only to re-read.",
			"- wait_ms (max 45000) blocks until something new happens. Loop on it while a turn runs.",
			"- detail=summary by default. Use full only for a specific turn you need verbatim.",
			"- Each call returns at most ~100 KB; more:true means call again (the cursor already points past what you got).",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			cursor: z.number().int().nonnegative().optional().describe("Last seq seen; omit for the start of the buffer."),
			detail: z.enum(["summary", "full"]).default("summary"),
			wait_ms: z.number().int().nonnegative().max(MAX_WAIT_MS).optional(),
		},
		annotations: annotate("Read events", { destructive: true }),
	},
	{
		name: "answer",
		title: "Answer pending UI",
		op: "answer",
		description: [
			"Respond to a pendingUi item from events.",
			"- Plan review: value {choice: one of the listed choices, feedback?, role?}. Use refine with feedback to request changes. execute approves.",
			"- Screen prompt (ask dialog): value is the raw keys to type; \\r is Enter. The screen is checked before typing.",
			"- Other dialog kinds return unsupported with what to do instead.",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			requestId: z.string().min(1),
			value: z.unknown(),
		},
		annotations: annotate("Answer pending UI", { destructive: true }),
	},
	{
		name: "agents",
		title: "Subagents",
		op: "agents",
		description: [
			'Subagents of a session, or of all sessions with sessionId "*".',
			"- list, read {agentId, fromByte?}: transcripts, paged by byte offset.",
			'- message {agentId|"*", text}, cancel. When capabilities.subagents is viaAgent, these are relayed by the main agent: they cost a model turn and depend on its compliance.',
		].join("\n"),
		shape: {
			chat,
			sessionId: z.union([sessionId, z.literal("*")]),
			action: z.enum(["list", "read", "message", "cancel"]),
			agentId: z.union([z.string().min(1), z.literal("*")]).optional(),
			text: z.string().optional().describe("Required for message."),
			fromByte: z.number().int().nonnegative().optional(),
		},
		annotations: annotate("Subagents", { destructive: true }),
	},
	{
		name: "exec",
		title: "Run command",
		op: "exec",
		description: [
			"Run a shell command directly in the session's folder, with no model turn. Returns stdout, stderr and exit code (40 s cap; longer runs return a jobId).",
			"- kind tool (arbitrary built-in tools) is unsupported until omp ships invoke_tool.",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			kind: z.enum(["bash", "tool"]),
			command: z.string().optional().describe("Required for bash."),
			cwd: z.string().optional().describe("Working directory relative to, and inside, the session root."),
			jobId: z.string().min(1).optional().describe("Fetch the result of a backgrounded run instead of starting one."),
		},
		annotations: annotate("Run command", { destructive: true }),
	},
	{
		name: "link",
		title: "Collab link",
		op: "link",
		description: [
			"Get an omp collab link so the human can watch (view, default) or drive (control) a session in a browser. Give control links only when the user asks.",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			access: z.enum(["view", "control"]).default("view"),
		},
		annotations: annotate("Collab link", { destructive: true }),
	},
	{
		name: "rpc_raw",
		title: "Raw RPC",
		op: "rpc_raw",
		description: [
			"Escape hatch: send any omp RPC command frame {type, ...} to a session and return the raw response. Use only when no other tool covers it, e.g. commands added in newer omp versions.",
		].join("\n"),
		shape: {
			chat,
			sessionId,
			frame: z.object({ type: z.string().min(1) }).passthrough(),
		},
		annotations: annotate("Raw RPC", { destructive: true }),
	},
	{
		name: "close_session",
		title: "Close session",
		op: "sessions",
		fixedArgs: { action: "close" },
		description: "Close a session's omp process (spawned sessions) or forget it. Only when the user asks.",
		shape: { chat, sessionId },
		annotations: annotate("Close session", { destructive: true }),
	},
	{
		name: "takeover",
		title: "Takeover session",
		op: "sessions",
		fixedArgs: { action: "takeover" },
		description: [
			"Convert a live window you can't fully control into a daemon-managed one (only when idle with an empty queue). Afterwards use link {access:control} to give the human a window.",
		].join("\n"),
		shape: { chat, sessionId },
		annotations: annotate("Takeover session", { destructive: true }),
	},
];

/** Splits "provider/modelId" on the first "/"; undefined when malformed. */
function splitModel(model: string): { provider: string; modelId: string } | undefined {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) return undefined;
	return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/**
 * Maps validated tool args to daemon args. `control.model` becomes the provider + modelId frame fields;
 * a malformed model yields an error envelope without calling the daemon.
 */
function toDaemonArgs(tool: string, chatName: string, args: Record<string, unknown>): Record<string, unknown> | Envelope {
	if (tool !== "control" || typeof args.model !== "string") return args;
	const { model, ...rest } = args;
	const split = splitModel(model);
	if (!split) return { ok: false, chat: chatName, error: 'model must be "provider/modelId"', inbox: [] };
	return { ...rest, provider: split.provider, modelId: split.modelId };
}

function isEnvelope(value: Record<string, unknown> | Envelope): value is Envelope {
	return "ok" in value && "inbox" in value;
}

function summarize(name: string, envelope: Envelope): string {
	return envelope.ok ? `${name}: ok` : `${name}: error: ${envelope.error ?? "unknown"}`;
}

/**
 * Last `events` cursor per (chat, sessionId), kept in memory so an `events` call without `cursor`
 * continues where this chat left off. Updated from every `events` result.
 */
export class CursorTracker {
	readonly #cursors = new Map<string, number>();

	get(chat: string, sessionId: string): number | undefined {
		return this.#cursors.get(`${chat}\u0000${sessionId}`);
	}

	set(chat: string, sessionId: string, cursor: number): void {
		this.#cursors.set(`${chat}\u0000${sessionId}`, cursor);
	}
}

/** Runtime check for a `sessions list` entry; daemon data is untrusted at this boundary. */
function isSessionRecord(value: unknown): value is { sessionId: string } {
	return typeof value === "object" && value !== null && "sessionId" in value && typeof value.sessionId === "string";
}

/**
 * Resolves `given` to a session id. An exact id wins; otherwise a unique prefix from `sessions list` is used.
 * Ambiguous prefixes are an error listing the candidates. A failed list leaves `given` for the daemon to judge.
 */
async function resolveSessionId(call: CallFn, chat: string, given: string, carried: InboxItem[]): Promise<string | { error: string }> {
	const list = await call(chat, "sessions", { action: "list" });
	carried.push(...list.inbox);
	const sessions = (list.data as { sessions?: unknown } | undefined)?.sessions;
	if (!list.ok || !Array.isArray(sessions)) return given;
	const ids = sessions.flatMap(session => (isSessionRecord(session) ? [session.sessionId] : []));
	if (ids.includes(given)) return given;
	const matches = ids.filter(id => id.startsWith(given));
	if (matches.length === 0) return given;
	const [only] = matches;
	if (matches.length === 1 && only !== undefined) return only;
	return { error: `sessionId "${given}" is ambiguous; matches: ${matches.join(", ")}` };
}

/** Runs one tool call: resolves the sessionId, fills in the tracked events cursor, and records the new cursor. */
async function invoke(call: CallFn, tracker: CursorTracker, tool: ToolDef, chat: string, args: Record<string, unknown>): Promise<Envelope> {
	const carried: InboxItem[] = [];
	let sessionId = args.sessionId;
	if (typeof sessionId === "string" && sessionId !== "*") {
		const resolved = await resolveSessionId(call, chat, sessionId, carried);
		if (typeof resolved !== "string") return { ok: false, chat, error: resolved.error, inbox: carried };
		sessionId = resolved;
	}
	let daemonArgs: Record<string, unknown> | Envelope = { ...args, ...tool.fixedArgs, ...(typeof sessionId === "string" ? { sessionId } : {}) };
	if (tool.name === "events" && typeof sessionId === "string" && args.cursor === undefined) {
		const tracked = tracker.get(chat, sessionId);
		if (tracked !== undefined) daemonArgs = { ...daemonArgs, cursor: tracked };
	}
	if (!isEnvelope(daemonArgs)) daemonArgs = toDaemonArgs(tool.name, chat, daemonArgs);
	const envelope = isEnvelope(daemonArgs) ? daemonArgs : await call(chat, tool.op, daemonArgs);
	if (tool.name === "events" && envelope.ok && typeof sessionId === "string") {
		const data = envelope.data;
		const cursor = data && typeof data === "object" && "cursor" in data ? data.cursor : undefined;
		if (typeof cursor === "number") tracker.set(chat, sessionId, cursor);
	}
	return carried.length > 0 ? { ...envelope, inbox: [...carried, ...envelope.inbox] } : envelope;
}

/**
 * Registers the oh-my-claude tools on `server`; each forwards its validated args to `call`. Extra tools named in
 * `disabled` are skipped; default tools and unknown names are ignored.
 */
export function registerTools(server: McpServer, call: CallFn, tracker: CursorTracker = new CursorTracker(), disabled: readonly string[] = []): void {
	for (const tool of tools) {
		if (disabled.includes(tool.name) && EXTRA_TOOLS.includes(tool.name)) continue;
		server.registerTool(
			tool.name,
			{ title: tool.title, description: tool.description, inputSchema: tool.shape, annotations: tool.annotations },
			async (input: Record<string, unknown>) => {
				const { chat: chatName, ...args } = input as { chat: string } & Record<string, unknown>;
				const envelope = await invoke(call, tracker, tool, chatName, args);
				return {
					content: [{ type: "text" as const, text: `${summarize(tool.name, envelope)}\n${JSON.stringify(envelope)}` }],
					structuredContent: envelope as unknown as Record<string, unknown>,
					isError: !envelope.ok,
				};
			},
		);
	}
}

export const TOOL_NAMES = tools.map(tool => tool.name);

/** Tools a client may use without per-tool configuration; every other tool is an "extra" that `disabledTools` can hide. */
export const DEFAULT_TOOLS: readonly string[] = ["sessions", "message", "status"];
export const EXTRA_TOOLS: readonly string[] = TOOL_NAMES.filter(n => !DEFAULT_TOOLS.includes(n));
