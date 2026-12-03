/**
 * Shared contracts for oh-my-claude. Every component imports from here; nothing else is shared.
 *
 * Components:
 *   extension  (src/extension) — loaded by omp in every session; connects to the daemon socket.
 *   daemon     (src/daemon)    — one per machine under flock; owns sessions, chats, PTY children, MCP-HTTP.
 *   mcp        (src/mcp)       — MCP tool layer (stdio for Claude Code, HTTP for claude.ai) talking to the daemon.
 *
 * Contract 1: daemon <-> extension, JSONL over a 0600 unix socket (`paths().socket`).
 * Commands use omp's RPC command vocabulary (docs: omp://rpc.md) plus `x_*` extensions defined here.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export const PROTOCOL_VERSION = 1;

// ─── Filesystem layout ────────────────────────────────────────────────────────

export const DEFAULT_RUN_ROOT = join(homedir(), ".omp", "run", "oh-my-claude");
export const DEFAULT_STATE_ROOT = join(homedir(), ".omp", "oh-my-claude");

/**
 * Runtime root (sockets, locks, pending inbox, bin); `OMC_HOME` overrides it.
 * Durable state (tsnet/, remote.json, oauth.json) lives under `stateRoot(root)`.
 */
export function paths(root = process.env.OMC_HOME ?? DEFAULT_RUN_ROOT) {
	const state = stateRoot(root);
	return {
		root,
		state,
		socket: join(root, "daemon.sock"),
		lock: join(root, "daemon.lock"),
		sessions: join(root, "sessions.json"),
		pendingInbox: join(root, "pending-inbox.jsonl"),
		audit: join(root, "audit.jsonl"),
		secrets: join(root, "secrets.json"),
		http: join(root, "http.sock"),
		binDir: join(state, "bin"),
		remote: join(state, "remote.json"),
		tsnetDir: join(state, "tsnet"),
		oauth: join(state, "oauth.json"),
		/** Spawned sessions a draining daemon stopped, for its successor to restore. */
		restore: join(root, "restore.json"),
	};
}

/**
 * Durable state root. `OMC_STATE` wins; a non-default runtime root (tests, `OMC_HOME`) keeps its state
 * under `<root>/state` so it stays isolated from the user's `~/.omp/oh-my-claude`.
 */
export function stateRoot(root: string = process.env.OMC_HOME ?? DEFAULT_RUN_ROOT): string {
	if (process.env.OMC_STATE) return process.env.OMC_STATE;
	return root === DEFAULT_RUN_ROOT ? DEFAULT_STATE_ROOT : join(root, "state");
}

/** Daemon waits this long after the last live (non-spawned) extension disconnects before shutting down. */
export const SHUTDOWN_GRACE_MS = 10_000;
/** Long-poll cap; claude.ai connector calls are cut off around 60 s. */
export const MAX_WAIT_MS = 45_000;
/** Env var a daemon-spawned child carries; its extension echoes it in `hello.spawnedBy`. */
export const SPAWN_TOKEN_ENV = "OMC_SPAWN_TOKEN";
/** Env var naming the extension file a daemon-spawned omp must run; other loaded copies stay inert. */
export const EXTENSION_ENTRY_ENV = "OMC_EXTENSION_ENTRY";

// ─── Capabilities (reported per session, on every MCP result) ────────────────

export type SessionKind = "live" | "spawned" | "stored";
/** How a capability is reachable in a session, best first. `assisted` = a human must act; always stated. */
export type Reach = "native" | "wrapper" | "multiplexer" | "pty" | "viaAgent" | "assisted" | "unsupported";

export interface Capabilities {
	kind: SessionKind;
	prompt: Reach;
	runCommand: Reach;
	planReview: Reach;
	dialogs: Reach;
	invokeTool: Reach;
	screen: Reach;
	/** list/read come from artifact transcripts; message/cancel are `viaAgent` until upstream ctx.subagents. */
	subagents: Reach;
	/** Human-readable caveats, e.g. "open it via sessions.takeover for full control". */
	notes: string[];
}

// ─── Session registry ─────────────────────────────────────────────────────────

export interface SessionInfo {
	sessionId: string;
	sessionFile?: string;
	cwd: string;
	title?: string;
	name?: string;
	kind: SessionKind;
	pid?: number;
	busy: boolean | null;
	pendingUi: PendingUi[];
	attachedChats: string[];
	capabilities: Capabilities;
	collabInstanceId?: string;
	/** tmux pane id when the live session runs inside tmux (`$TMUX_PANE`). */
	tmuxPane?: string;
}

/** One answer a plan review offers; `id` is what `x_plan_resolve` sends back as `choice`. */
export interface PlanOption {
	id: string;
	label: string;
	disabled?: boolean;
}

/** A plan review awaiting an answer, as the extension reports it. */
export interface PlanReviewFrame {
	reviewId: string;
	title?: string;
	planPath?: string;
	planContent?: string;
	choices: PlanOption[];
	tiers?: unknown[];
}

export type PendingUi =
	| { requestId: string; kind: "plan_review"; title?: string; planPath?: string; planContent?: string; choices: PlanOption[]; tiers?: unknown[] }
	| { requestId: string; kind: "select" | "confirm" | "input" | "editor" | "form" | "approval"; payload: unknown }
	| { requestId: string; kind: "screen_prompt"; screen: string; question?: string };

// ─── Contract 1 frames ────────────────────────────────────────────────────────

/** RPC-shaped command (omp://rpc.md `RpcCommand`) or one of ours. `type` is the discriminator. */
export type Command = RpcCommand | XCommand;

/** The omp RPC commands this daemon types. Anything else is sent only through `rpc_raw` as a `RawCommand`. */
export type RpcCommand =
	| { type: "prompt"; message: string; streamingBehavior?: "steer" | "followUp" }
	| { type: "steer"; message: string }
	| { type: "follow_up"; message: string }
	| { type: "abort" }
	| { type: "abort_and_prompt"; message: string }
	| { type: "get_state" }
	| { type: "get_entries"; since?: string }
	| { type: "set_model"; provider: string; modelId: string; thinkingLevel?: string }
	| { type: "set_thinking_level"; level: string }
	| { type: "compact"; customInstructions?: string }
	| { type: "get_subagents" }
	| { type: "get_subagent_messages"; subagentId?: string; fromByte?: number }
	| { type: "steer_subagent"; subagentId: string; message: string }
	| { type: "cancel_subagent"; subagentId: string }
	| { type: "get_available_commands" };

/** Passthrough for the `rpc_raw` op only: an omp RPC command this module does not type. */
export interface RawCommand {
	type: string;
	[k: string]: unknown;
}

export type XCommand =
	| { type: "x_deliver"; message: string; mode: "prompt" | "steer" | "follow_up" | "aside" }
	| { type: "x_plan_resolve"; reviewId: string; choice: string; feedback?: string; role?: string }
	| { type: "x_mode_set"; mode: "plan" | "vibe" | "goal" | "loop"; action: string; objective?: string }
	| { type: "x_mode_get" }
	| { type: "x_run_command"; text: string }
	| { type: "x_set_editor_text"; text: string }
	| { type: "x_notice"; text: string }
	| { type: "x_log"; text: string }
	| { type: "x_shutdown" }
	| { type: "x_screen" }
	| { type: "x_open_plan_review" }
	/** Returns the queued message texts; currently unsupported (omp exposes only hasPendingMessages). */
	| { type: "x_queue_snapshot" }
	/** Aborts a busy session and restores its queued messages to the input; used by takeover. */
	| { type: "abort_and_restore_queue" };

/** Reply data of `x_queue_snapshot`. */
export interface QueueSnapshot {
	texts: string[];
}

/** Extension -> daemon, first frame. */
export interface HelloFrame {
	t: "hello";
	proto: number;
	pid: number;
	sessionId: string;
	sessionFile?: string;
	cwd: string;
	title?: string;
	/** Present iff spawned by the daemon (value of $OMC_SPAWN_TOKEN). */
	spawnedBy?: string;
	tmuxPane?: string;
	/** tmux server socket path (first field of `$TMUX`); the daemon must query the same server as `tmuxPane`. */
	tmuxSocket?: string;
	/** Present iff omp runs under `oh-my-claude wrap` (value of $OMC_WRAP_SOCK). Preferred over tmux. */
	wrapSock?: string;
	/** Extension-reachable capability reach (daemon may upgrade via multiplexer/pty). */
	reach: Partial<Capabilities>;
	/** Process diagnostics for the audit log: who started this omp and with which oh-my-claude-relevant env. */
	proc?: { ppid: number; argv: string[]; env: Record<string, string> };
	/** Content hash of the extension's code (src/ tree) at load; a daemon running other code drains when it matches the install. */
	codeHash?: string;
}

export type ExtToDaemon =
	| HelloFrame
	| { t: "res"; id: string; success: true; data?: unknown }
	| { t: "res"; id: string; success: false; error: string; unsupported?: boolean }
	| { t: "evt"; seq: number; ev: SessionEvent }
	| { t: "session_changed"; sessionId: string; sessionFile?: string; cwd: string; title?: string }
	| { t: "to_claude"; chat?: string; text: string }
	| { t: "pong" };

export type DaemonToExt =
	| { t: "welcome"; proto: number; attachedChats: string[] }
	| { t: "cmd"; id: string; cmd: Command | RawCommand }
	| { t: "attach_changed"; attachedChats: string[] }
	/** The session is already bound to another live extension connection; this extension goes inert. */
	| { t: "rejected"; reason: string }
	| { t: "ping" };

/** omp AgentSessionEvent passthrough plus the extension-observed events we rely on. */
export type SessionEvent =
	| ({ type: "plan_review_requested" } & PlanReviewFrame)
	| { type: "plan_review_resolved"; reviewId: string; choice?: string; by: "local" | "extension" }
	| { type: "mode_changed"; state: unknown }
	| { type: "busy"; busy: boolean }
	| { type: string; [k: string]: unknown };

export function encode(frame: unknown): string {
	return `${JSON.stringify(frame)}\n`;
}

/** Incremental JSONL splitter for socket streams. */
export class LineDecoder {
	#buf = "";
	push(chunk: string): unknown[] {
		this.#buf += chunk;
		const out: unknown[] = [];
		let nl = this.#buf.indexOf("\n");
		while (nl >= 0) {
			const line = this.#buf.slice(0, nl).trim();
			this.#buf = this.#buf.slice(nl + 1);
			if (line) out.push(JSON.parse(line));
			nl = this.#buf.indexOf("\n");
		}
		return out;
	}
}

// ─── Daemon client API (used by the MCP layer; JSONL over the same socket) ─────

/** MCP layer connects with `{t:"client", proto, token, role}`; then sends `{t:"call", id, op, args}`. */
export interface ClientHello {
	t: "client";
	proto: number;
	/** Bearer token from `paths().secrets`; required for every non-extension client. */
	token: string;
	/** `cli` connections keep the daemon alive while open; `mcp` (the default) only hold it per in-flight call. */
	role?: "cli" | "mcp";
}

export type ClientOp =
	| "sessions"
	| "send"
	| "message"
	| "status"
	| "control"
	| "events"
	| "answer"
	| "agents"
	| "exec"
	| "link"
	| "rpc_raw"
	| "remote";

/** Where a call came from, set by the daemon's transport (never trusted from the caller); recorded in the audit log. */
export interface CallOrigin {
	via: "unix" | "tailnet" | "funnel";
	/** Tailnet user (or tags) for tailnet calls. */
	user?: string;
	/** OAuth client for funnel calls. */
	clientId?: string;
	ip?: string;
}

export interface ClientCall {
	t: "call";
	id: string;
	chat: string;
	op: ClientOp;
	args: Record<string, unknown>;
	origin?: CallOrigin;
}

/** Every op result is wrapped in this envelope. */
export interface Envelope<T = unknown> {
	ok: boolean;
	chat: string;
	data?: T;
	error?: string;
	attachedChats?: string[];
	capabilities?: Capabilities;
	inbox: InboxItem[];
}

export interface InboxItem {
	id: string;
	at: string;
	from: "omp" | "daemon";
	sessionId?: string;
	/** Set on notices about a dialog or plan review; dropped from every inbox once that request resolves. */
	requestId?: string;
	text: string;
}

export type ClientFrame = { t: "result"; id: string; envelope: Envelope };

/** `exec` op args. A new bash command runs in the session cwd; a `jobId` fetches the output of a job that outlived its cap. */
export type ExecArgs =
	| { sessionId: string; kind: "bash"; command: string; cwd?: string }
	| { sessionId: string; kind: "bash"; jobId: string };

/** `exec` op result. `jobId` is present only when the call returned before the command finished. */
export interface ExecResult {
	timedOut: boolean;
	jobId?: string;
	running: boolean;
	exitCode?: number;
	stdout: string;
	stderr: string;
	truncated: boolean;
}

/** `settings` action result. `restartRequired` is true whenever config.yml was written. */
export interface SettingsResult {
	get: Record<string, unknown>;
	set: { key: string; value: unknown }[];
	restartRequired: boolean;
	note?: string;
}

// ─── Wrapper control socket ($OMC_WRAP_SOCK, 0600, JSONL; daemon is the only client) ─────

/** Daemon -> wrapper. `type` sends raw bytes to the child PTY only after `expect` (regex source) matches the screen. */
export type WrapRequest =
	| { t: "screen"; id: string }
	| { t: "type"; id: string; data: string; expect?: string; timeoutMs?: number };

export type WrapResponse =
	| { t: "screen"; id: string; rows: string[]; cursor: { x: number; y: number }; cols: number }
	| { t: "typed"; id: string; ok: true }
	| { t: "typed"; id: string; ok: false; error: "expect_timeout" | "child_exited"; screen?: string[] };
