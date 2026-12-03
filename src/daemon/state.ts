import { randomUUID } from "node:crypto";
import { existsSync, type FSWatcher, readFileSync, rmSync, statSync, watch as fsWatch, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { audit } from "./audit.ts";
import { codeHash } from "../version.ts";
import { Chats, loadPending, persistPending } from "./chats.ts";
import { collabLink } from "./collab.ts";
import { BashJobs, childEnv, resolveInside } from "./exec.ts";
import { expectThenType, type TypeTarget } from "./expect.ts";
import { waitLeaseFree } from "./lease.ts";
import { parseModelRef, resolveOmp } from "./omp.ts";
import { PtyChild } from "./pty.ts";
import type { RemoteAdmin } from "../remote/index.ts";
import { applySettings, type SettingsRequest } from "./settings.ts";
import { capValue, EVENTS_BUDGET_BYTES, EventRing, pageEvents } from "./ring.ts";
import { scanStored, storedPage } from "./stored.ts";
import { listSubagents, readSubagent, scanSubagents, type ScanMemo } from "./subagents.ts";
import { lastTurnFromTranscript } from "./transcript.ts";
import { type DeliveryMode, initialFacts, type RunFacts, type RunSignal, type RunState, type RunView, step, view } from "./run-state.ts";
import { planActionOf } from "./plan-message.ts";
import { TmuxPane } from "./tmux.ts";
import { WrapTarget } from "./wrap.ts";
import {
	type Capabilities,
	type ClientCall,
	type Command,
	type PlanOption,
	type RawCommand,
	type DaemonToExt,
	type Envelope,
	type ExtToDaemon,
	type HelloFrame,
	MAX_WAIT_MS,
	type PendingUi,
	type Reach,
	SPAWN_TOKEN_ENV,
	EXTENSION_ENTRY_ENV,
	type SessionEvent,
	type SessionInfo,
} from "../protocol.ts";

export interface Layout {
	root: string;
	socket: string;
	lock: string;
	sessions: string;
	pendingInbox: string;
	audit: string;
	secrets: string;
	restore: string;
}

export interface Wire {
	send(frame: DaemonToExt): void;
}

type ExtRes = Extract<ExtToDaemon, { t: "res" }>;
type Deferred<T> = PromiseWithResolvers<T>;

interface Spawn {
	pty: PtyChild;
	bound: Deferred<string>;
}

interface Live {
	sessionId: string;
	cwd: string;
	sessionFile?: string;
	title?: string;
	name?: string;
	pid?: number;
	busy: boolean | null;
	pendingUi: PendingUi[];
	attached: Set<string>;
	tmuxPane?: string;
	tmuxSocket?: string;
	/** Present iff the session runs under `oh-my-claude wrap`; the wrapper PTY is the preferred route. */
	wrapSock?: string;
	collabInstanceId?: string;
	ring: EventRing;
	ext?: { wire: Wire; spawned: boolean };
	pty?: PtyChild;
	/** Spawn token of the PTY this session runs under; survives omp restarts (new pid) inside the same PTY. */
	spawnToken?: string;
	replies: Map<string, Deferred<ExtRes>>;
	run: RunFacts;
	runState: RunState;
	runStale: boolean;
	/** The chat whose message started or joined the current run; its completion is logged as sent to that chat. */
	runChat?: string;
	/** The last run that completed, kept for `status` when the current run has no reply in view. */
	lastCompleted?: { runId: number; startedBy: string; reply?: string; at: number };
	watch?: RunWatch;
	/** Ids this session had before continuing under its current one (plan execute, fork, /new). */
	continuedFrom?: string[];
	/** When a non-spawned session's extension disconnected; a hello from the same pid within REATTACH_WINDOW_MS rebinds it. */
	detachedAt?: number;
}

interface RunWatch {
	timer: Timer;
	watcher?: FSWatcher;
	memo: ScanMemo;
	/** Main transcript size at the last scan; -1 before the first. */
	mainSize: number;
}

const SPAWN_TIMEOUT_MS = 30_000;
/** How long a spawned session stays bound after its omp disconnects, so a restarted omp (same session id) can reattach. */
const REATTACH_WINDOW_MS = 15_000;
/** Extension entry loaded into every daemon-spawned omp so it connects back to the daemon. */
const EXTENSION_ENTRY = fileURLToPath(new URL("../extension/index.ts", import.meta.url));
const CALL_TIMEOUT_MS = 60_000;
const ANSWER_TIMEOUT_MS = 10_000;
/** omp's composer box bottom border. An empty composer draws no prompt glyph, so the box marks readiness. */
const PROMPT_RE = /╰─/;
/** Ctrl-U: omp's `editor.deleteToLineStart`, clears any text left in the composer before typing. */
const CLEAR_LINE = "\x15";
/** Errors quote at most this many trailing screen lines. */
const ERROR_SCREEN_LINES = 20;

/** The extension does not implement this operation; the caller may fall back to another route. */
export class Unsupported extends Error {}
/** A hello for a session whose extension connection is still open; the live connection keeps the binding. */
export class HelloRejected extends Error {}

function errMsg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Plan-review answer: a bare choice string, or an object carrying feedback (for `refine`) or role. */
interface PlanAnswer {
	choice: string;
	feedback?: string;
	role?: string;
}

/** Owns sessions, chats, PTY children and lifecycle. Socket transport lives in server.ts. */
export class Daemon {
	readonly chats = new Chats();
	readonly done: Promise<void>;
	#live = new Map<string, Live>();
	/** Old session id → the id it continued under; chains resolve to the current id. */
	#aliases = new Map<string, string>();
	/** Run facts of sessions that ended, so `status` reports `failed` instead of "no live session". */
	#ended = new Map<string, RunFacts>();
	#spawns = new Map<string, Spawn>();
	/** Open client connections and in-flight requests; each keeps the daemon from its grace shutdown. */
	#holds = 0;
	#remote?: RemoteAdmin;
	#cancelGrace?: () => void;
	#stopping = false;
	/** A newer plugin version is installed: refuse spawns, wait for spawned sessions to go idle, then exit for a respawn. */
	#draining = false;
	#inflight = 0;
	#finish: () => void;
	/** The real omp binary, resolved once at start (shims skipped). Undefined: omp is not installed. */
	readonly #omp = resolveOmp();
	readonly #jobs = new BashJobs();

	constructor(
		readonly layout: Layout,
		private readonly graceMs: number,
		/** `loaded`: hash of the code this daemon runs. `onDisk`: hash of the installed code now (re-read on demand). */
		private readonly code: { loaded: string; onDisk: () => string } = defaultCode(),
	) {
		const d = Promise.withResolvers<void>();
		audit(layout.audit, { op: "daemon_start", pid: process.pid, codeHash: this.code.loaded });
		this.done = d.promise;
		this.#finish = d.resolve;
		this.chats.restore(loadPending(layout.pendingInbox));
		rmSync(layout.pendingInbox, { force: true });
		this.#scheduleGrace();
	}

	get draining(): boolean {
		return this.#draining;
	}

	/** Starts draining when a hello carries the code now installed on disk and it differs from what this daemon runs. */
	#maybeDrain(h: HelloFrame): void {
		if (this.#draining || this.#stopping || !h.codeHash || h.codeHash === this.code.loaded) return;
		if (this.code.onDisk() !== h.codeHash) return; // e.g. an older or foreign extension copy: not an update
		this.#draining = true;
		audit(this.layout.audit, { op: "drain_start", loaded: this.code.loaded, installed: h.codeHash, pid: h.pid });
		for (const l of this.#live.values()) {
			if (l.pty) this.#notifyAttached(l, `oh-my-claude updated: daemon will restart once session ${l.sessionId} is idle; it is then restored`);
		}
		queueMicrotask(() => this.#checkDrain());
	}

	/** Exits once draining, with no request in flight, no pending spawn, and no busy spawned session. */
	#checkDrain(): void {
		if (!this.#draining || this.#stopping || this.#inflight > 0 || this.#spawns.size > 0) return;
		const spawned = [...this.#live.values()].filter((l) => l.pty);
		// busy === null (extension gone) cannot become idle; only a known-busy turn blocks the restart.
		if (spawned.some((l) => l.busy === true)) return;
		for (const l of spawned) if (l.busy === null) audit(this.layout.audit, { op: "drain_skip_unknown", sessionId: l.sessionId });
		const restore: RestoreEntry[] = spawned.map((l) => ({
			sessionId: l.sessionId,
			cwd: l.cwd,
			attached: [...l.attached],
			planReview: l.pendingUi.some((p) => p.kind === "plan_review"),
		}));
		writeFileSync(this.layout.restore, `${JSON.stringify(restore)}\n`, { mode: 0o600 });
		audit(this.layout.audit, { op: "drain_exit", restore: restore.map((r) => r.sessionId) });
		void this.shutdown();
	}

	/** Restores the spawned sessions a draining predecessor stopped; called once after start. */
	async restoreAfterUpdate(): Promise<void> {
		let entries: RestoreEntry[];
		try {
			entries = JSON.parse(readFileSync(this.layout.restore, "utf8")) as RestoreEntry[];
		} catch {
			return;
		}
		rmSync(this.layout.restore, { force: true });
		const release = this.hold();
		try {
			for (const r of entries) {
				try {
					await waitLeaseFree(this.#ompBin(), r.sessionId);
					const id = await this.#spawn(["--restore", r.sessionId], r.cwd, undefined);
					const l = this.#live.get(id);
					if (!l) continue;
					for (const c of r.attached) l.attached.add(c);
					if (r.planReview) await this.#call(l, { type: "x_open_plan_review" }).catch(() => {});
					this.#notifyAttached(l, `session ${r.sessionId} restored after the oh-my-claude update${id === r.sessionId ? "" : ` as ${id}`}`);
					audit(this.layout.audit, { op: "restored", sessionId: r.sessionId, as: id });
				} catch (e) {
					for (const c of r.attached) this.chats.notify(c, { from: "daemon", sessionId: r.sessionId, text: `restore after update failed: ${errMsg(e)}` });
					audit(this.layout.audit, { op: "restore_failed", sessionId: r.sessionId, error: errMsg(e) });
				}
			}
		} finally {
			release();
		}
	}

	#ompBin(): string {
		if (!this.#omp) throw new Error("omp not found on PATH (oh-my-claude shims are skipped)");
		return this.#omp;
	}

	// ─── extension connections ──────────────────────────────────────────────

	#liveBySpawnToken(token: string): Live | undefined {
		for (const l of this.#live.values()) if (l.spawnToken === token) return l;
		return undefined;
	}

	/**
	 * Registers an extension hello. Returns the chats currently attached to the session.
	 * The live connection wins: a hello for a session whose extension connection is still open throws HelloRejected.
	 */
	attachExt(h: HelloFrame, wire: Wire): string[] {
		const pending = h.spawnedBy ? this.#spawns.get(h.spawnedBy) : undefined;
		let l = this.#live.get(this.#resolve(h.sessionId));
		// A restarted omp (new pid, same PTY and spawn token) may announce a different session id: rebind the live session.
		let owner = h.spawnedBy && !pending ? this.#liveBySpawnToken(h.spawnedBy) : undefined;
		// An extension reloaded in the same omp process (new session id) rebinds the session it left moments ago.
		if (!l && !owner && !pending) owner = this.#detachedByPid(h.pid);
		const holder = l?.ext ? l : owner?.ext ? owner : undefined;
		if (holder?.ext && holder.ext.wire !== wire) {
			const reason = `session ${holder.sessionId} already attached by pid ${holder.pid}`;
			audit(this.layout.audit, { op: "ext_rejected", sessionId: h.sessionId, pid: h.pid, reason, proc: h.proc });
			throw new HelloRejected(reason);
		}
		if (pending) this.#spawns.delete(h.spawnedBy as string);
		let continued: string | undefined;
		if (!l && owner) {
			continued = owner.sessionId;
			this.#continue(owner, h.sessionId);
			l = owner;
		}
		if (!l) {
			l = newLive(h.sessionId, h.cwd);
			this.#live.set(h.sessionId, l);
		}
		l.cwd = h.cwd;
		l.sessionFile = h.sessionFile;
		l.title = h.title;
		l.pid = h.pid;
		l.tmuxPane = h.tmuxPane;
		l.tmuxSocket = h.tmuxSocket;
		l.wrapSock = h.wrapSock;
		l.ext = { wire, spawned: pending !== undefined || l.pty !== undefined };
		l.detachedAt = undefined;
		if (continued) this.#log(l, `session ${continued} continued in ${l.sessionId}`);
		if (pending) {
			l.pty = pending.pty;
			l.spawnToken = h.spawnedBy;
			pending.bound.resolve(h.sessionId);
		}
		this.#cancel();
		audit(this.layout.audit, {
			op: "ext_hello", sessionId: h.sessionId, sessionFile: h.sessionFile, pid: h.pid, spawnedBy: h.spawnedBy, pendingSpawn: pending !== undefined,
			rebound: owner !== undefined && l === owner, proc: h.proc, codeHash: h.codeHash,
		});
		this.#maybeDrain(h);
		return [...l.attached];
	}

	detachExt(sessionId: string, wire: Wire): void {
		const l = this.#live.get(this.#resolve(sessionId));
		audit(this.layout.audit, { op: "ext_bye", sessionId, pid: l?.pid, current: l?.ext?.wire === wire });
		if (!l || l.ext?.wire !== wire) return;
		l.ext = undefined;
		l.busy = null;
		for (const p of l.replies.values()) p.reject(new Error("extension disconnected"));
		l.replies.clear();
		if (!l.pty) {
			// Wait out the window in case omp comes back: the same PTY (spawn token) or the same process (pid).
			l.detachedAt = Date.now();
			this.#expireAfterWindow(l);
		}
		this.#scheduleGrace();
	}

	/** An omp that disconnected may come back (same id, or a new one via spawn token or pid); drop it only if it stays gone. */
	#expireAfterWindow(l: Live): void {
		setTimeout(() => {
			if (this.#live.get(l.sessionId) !== l || l.ext || l.pty) return;
			this.#live.delete(l.sessionId);
			this.#gone(l, "omp disconnected and did not come back");
			this.#notifyAttached(l, `session ${l.sessionId} disconnected`);
			this.#scheduleGrace();
		}, REATTACH_WINDOW_MS);
	}

	onExtFrame(sessionId: string, f: ExtToDaemon): void {
		const l = this.#live.get(this.#resolve(sessionId));
		if (!l) return;
		switch (f.t) {
			case "res": {
				const p = l.replies.get(f.id);
				l.replies.delete(f.id);
				p?.resolve(f);
				return;
			}
			case "evt":
				this.#onEvent(l, f.ev);
				return;
			case "session_changed":
				if (f.sessionId !== l.sessionId) {
					const old = l.sessionId;
					this.#continue(l, f.sessionId);
					this.#log(l, `session ${old} continued in ${l.sessionId}`);
				}
				l.sessionFile = f.sessionFile;
				l.cwd = f.cwd;
				l.title = f.title;
				return;
			case "to_claude": {
				const targets = f.chat ? [f.chat] : [...l.attached];
				for (const c of targets) this.chats.notify(c, { from: "omp", sessionId: l.sessionId, text: f.text });
				return;
			}
			default:
				return;
		}
	}

	#onEvent(l: Live, ev: SessionEvent): void {
		l.ring.push(ev);
		const o = ev as Record<string, unknown>;
		this.#signal(l, runSignalOf(ev));
		switch (ev.type) {
			case "plan_review_requested":
				l.pendingUi.push({
					requestId: String(o.reviewId),
					kind: "plan_review",
					title: o.title as string | undefined,
					planPath: o.planPath as string | undefined,
					planContent: o.planContent as string | undefined,
					choices: (o.choices as PlanOption[] | undefined) ?? [],
					tiers: o.tiers as unknown[] | undefined,
				});
				this.#signal(l, { t: "pending", pending: l.pendingUi });
				this.#notifyAttached(l, `plan review ${String(o.reviewId)} pending; answer with the answer op`, String(o.reviewId));
				return;
			case "plan_review_resolved":
				this.#resolveRequest(l, String(o.reviewId));
				return;
			case "tool_execution_start":
				if (o.toolName === "ask") this.#openAsk(l, String(o.toolCallId), questionText(o.args));
				return;
			case "tool_execution_end":
				if (o.toolName === "ask") this.#resolveRequest(l, String(o.toolCallId));
				return;
			case "busy":
				l.busy = o.busy === true;
				if (!l.busy) this.#checkDrain();
				return;
			default:
				return;
		}
	}

	/** A plan review or ask dialog is no longer pending: forget it and retract its notices from every inbox. */
	#resolveRequest(l: Live, requestId: string): void {
		l.pendingUi = l.pendingUi.filter((p) => p.requestId !== requestId);
		this.#signal(l, { t: "pending", pending: l.pendingUi });
		this.chats.dropRequest(l.sessionId, requestId);
	}

	/** An `ask` tool is on screen: capture the screen so the answer can be checked against it before typing. */
	#openAsk(l: Live, requestId: string, question: string | undefined): void {
		const ui = { requestId, kind: "screen_prompt" as const, screen: "", ...(question ? { question } : {}) };
		l.pendingUi.push(ui);
		this.#signal(l, { t: "pending", pending: l.pendingUi });
		this.#notifyAttached(l, `ask dialog ${requestId} pending; answer with the answer op`, requestId);
		this.#screen(l).then(
			(s) => {
				ui.screen = s;
			},
			() => {},
		);
	}

	// ─── lifecycle ──────────────────────────────────────────────────────────

	#liveCount(): number {
		return this.#live.size;
	}

	#scheduleGrace(): void {
		if (this.#stopping || this.#liveCount() > 0 || this.#spawns.size > 0 || this.#holds > 0) return;
		this.#cancel();
		const t = setTimeout(() => void this.shutdown(), this.graceMs);
		this.#cancelGrace = () => clearTimeout(t);
	}

	/** Keeps the daemon running until the returned release runs; the last release re-arms grace. */
	hold(): () => void {
		this.#holds++;
		this.#cancel();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#holds--;
			this.#scheduleGrace();
		};
	}

	#cancel(): void {
		this.#cancelGrace?.();
		this.#cancelGrace = undefined;
	}

	/** Stops spawned PTY children, persists undelivered inbox items, and resolves `done`. */
	async shutdown(): Promise<void> {
		if (this.#stopping) return this.done;
		this.#stopping = true;
		this.#cancel();
		const sessions = [...this.#live.values()];
		for (const l of sessions) this.#unwatch(l);
		for (const l of sessions) {
			if (l.pty) {
				this.#notifyAttached(
					l,
					this.#draining
						? `daemon restarting for the oh-my-claude update: session ${l.sessionId} is restored by the new daemon`
						: `daemon stopping: spawned session ${l.sessionId} stopped; resume with id ${l.sessionId}`,
				);
			}
		}
		persistPending(this.layout.pendingInbox, this.chats.pending());
		this.#jobs.killAll();
		await Promise.all(sessions.flatMap((l) => (l.pty ? [l.pty.stop()] : [])));
		this.#finish();
		return this.done;
	}

	// ─── client ops ─────────────────────────────────────────────────────────

	async handle(call: ClientCall): Promise<Envelope> {
		let ok = true;
		let data: unknown;
		let error: string | undefined;
		const sid = call.args.sessionId;
		const sessionScoped = typeof sid === "string" && sid !== "*";
		this.#inflight++;
		try {
			const pre = sessionScoped ? this.#live.get(this.#resolve(sid)) : undefined;
			const leaving = call.op === "sessions" && (call.args.action === "close" || call.args.action === "detach");
			if (pre && !leaving) this.#attachChat(pre, call.chat, call.args.plan);
			data = await this.#op(call);
		} catch (e) {
			ok = false;
			error = errMsg(e);
		} finally {
			this.#inflight--;
			// After the reply is on its way: a drain may be waiting for this request.
			setTimeout(() => this.#checkDrain(), 0);
		}
		audit(this.layout.audit, { chat: call.chat, op: call.op, sessionId: call.args.sessionId, ok, error, ...call.origin });
		if (ok && sessionScoped && isExtraAction(call.op, call.args)) {
			const l = this.#live.get(this.#resolve(sid));
			if (l) this.#log(l, `Claude (chat ${call.chat}) ran: ${call.op} ${shortArgs(call.args)}`);
		}
		const env: Envelope = { ok, chat: call.chat, inbox: this.chats.drain(call.chat) };
		if (ok) env.data = data;
		else env.error = error;
		if (sessionScoped) {
			const l = this.#live.get(this.#resolve(sid));
			env.capabilities = this.#caps(l);
			if (l) env.attachedChats = [...l.attached];
		}
		return env;
	}

	/** Implicit attach: any session-scoped call attaches its chat. The first chat of a live session gets plan mode. */
	#attachChat(l: Live, chat: string, plan: unknown): void {
		if (l.attached.has(chat)) return;
		const first = l.attached.size === 0;
		l.attached.add(chat);
		this.#notifyChanged(l);
		if (first && l.ext && !l.pty && plan !== false) {
			this.#call(l, { type: "x_mode_set", mode: "plan", action: "enter" }).catch(() => {});
		}
	}

	#op(call: ClientCall): Promise<unknown> {
		const a = call.args;
		switch (call.op) {
			case "sessions":
				return this.#sessions(call.chat, a);
			case "message":
				return this.#message({ ...a, chat: call.chat });
			case "status":
				return this.#status(a);
			case "send":
				return this.#send({ ...a, chat: call.chat });
			case "control":
				return this.#control(a);
			case "events":
				return this.#events(call.chat, a);
			case "answer":
				return this.#answer(a);
			case "agents":
				return this.#agents(a);
			case "exec":
				return this.#exec(a);
			case "link":
				return this.#link(a);
			case "rpc_raw":
				return this.#rpcRaw(a);
			case "remote":
				if (!this.#remote) throw new Error("remote runtime not started");
				return this.#remote.action(a);
			default:
				throw new Error(`unknown op ${String(call.op)}`);
		}
	}

	async #sessions(chat: string, a: Record<string, unknown>): Promise<unknown> {
		switch (a.action) {
			case "list":
				return this.#list(a);
			case "open":
				return this.#open(chat, a);
			case "attach": {
				// Attachment itself happens in handle(); this returns the resulting state.
				return this.#info(this.#get(a.sessionId));
			}
			case "detach": {
				const l = this.#get(a.sessionId);
				l.attached.delete(chat);
				this.#notifyChanged(l);
				return this.#info(l);
			}
			case "close": {
				const l = this.#get(a.sessionId);
				if (l.pty) await l.pty.stop();
				else this.#sendCmd(l, { type: "x_shutdown" });
				return { closed: true };
			}
			case "rename": {
				const l = this.#get(a.sessionId);
				l.name = String(a.name);
				return this.#info(l);
			}
			case "takeover":
				return this.#takeover(chat, a);
			default:
				throw new Error(`unknown sessions action ${String(a.action)}`);
		}
	}

	/** Live sessions plus one page of stored sessions (default 10). Live sessions are listed on the first page only. */
	async #list(a: Record<string, unknown>): Promise<{ sessions: SessionInfo[]; nextCursor?: number }> {
		const limit = typeof a.limit === "number" ? a.limit : 10;
		const cursor = typeof a.cursor === "number" ? a.cursor : 0;
		const live = cursor === 0 ? [...this.#live.values()].map((l) => this.#info(l)) : [];
		const page = await storedPage({ limit, cursor, exclude: new Set(this.#live.keys()) });
		const stored = page.items.map(
			(s): SessionInfo => ({
				sessionId: s.sessionId,
				sessionFile: s.sessionFile,
				cwd: s.cwd,
				title: s.title,
				kind: "stored",
				busy: null,
				pendingUi: [],
				attachedChats: [],
				capabilities: this.#caps(undefined),
			}),
		);
		return { sessions: [...live, ...stored], ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}) };
	}

	async #open(chat: string, a: Record<string, unknown>): Promise<unknown> {
		const model = parseModelRef(a.model);
		const args = [
			...(typeof a.resume === "string" ? ["--resume", a.resume] : []),
			...(model ? ["--model", model] : []),
		];
		const sessionId = await this.#spawn(args, String(a.cwd), a.plan !== false);
		const l = this.#live.get(sessionId);
		if (!l) return { sessionId };
		l.attached.add(chat);
		this.#notifyChanged(l);
		return this.#info(l);
	}

	/**
	 * Restores a live session in a daemon PTY. A busy session is first told to abort and restore its queue;
	 * a pending plan review is reopened in the restored session.
	 */
	async #takeover(chat: string, a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		if (l.pty) throw new Error("session is already daemon-spawned");
		if (!l.ext) throw new Error("session extension not connected");
		const { sessionId: id, cwd } = l;
		// omp writes the session file with its first turn; `--restore` of a turn-less session fails with "not found".
		// Refuse before x_shutdown so the user's window keeps running.
		if (!l.sessionFile || !existsSync(l.sessionFile)) throw new Error("takeover refused: session has no saved turns yet, so it cannot be restored; send a prompt first or open a new session");
		// A session that has not run a turn since connecting has no busy event yet (null): ask the session.
		const idle = l.busy === false || (l.busy === null && JSON.stringify(await this.#call(l, { type: "get_state" })).includes('"isIdle":true'));
		if (!idle) {
			try {
				await this.#call(l, { type: "abort_and_restore_queue" });
			} catch (e) {
				if (e instanceof Unsupported) {
					throw new Error("takeover refused: session is busy and its extension cannot abort_and_restore_queue");
				}
				throw e;
			}
		}
		const hadPlanReview = l.pendingUi.some((p) => p.kind === "plan_review");
		this.#sendCmd(l, { type: "x_shutdown" });
		await waitLeaseFree(this.#ompBin(), id);
		const newId = await this.#spawn(["--restore", id], cwd, undefined);
		const nl = this.#live.get(newId);
		let note = "session restored in a daemon PTY; use link for the collab control link";
		if (nl) {
			nl.attached.add(chat);
			if (hadPlanReview) {
				try {
					await this.#call(nl, { type: "x_open_plan_review" });
					note += "; pending plan review reopened";
				} catch (e) {
					note += `; plan review not reopened: ${errMsg(e)}`;
				}
			}
		}
		return { sessionId: newId, note };
	}

	/**
	 * Starts omp on a PTY and waits for its extension. `plan` true/false sets plan mode explicitly before returning,
	 * since omp's own `plan.defaultOnStartup` may start it in either mode; undefined leaves omp's choice (restores).
	 */
	async #spawn(args: string[], cwd: string, plan: boolean | undefined): Promise<string> {
		if (this.#draining) throw new Error("daemon updating to new oh-my-claude code, retry in a moment");
		const token = randomUUID();
		this.#cancel(); // a pending spawn keeps the daemon up until the child connects or fails
		const bound = Promise.withResolvers<string>();
		const pty = new PtyChild([this.#ompBin(), "-e", EXTENSION_ENTRY, ...args], { cwd, env: { ...childEnv(), [SPAWN_TOKEN_ENV]: token, [EXTENSION_ENTRY_ENV]: EXTENSION_ENTRY } });
		this.#spawns.set(token, { pty, bound });
		pty.exited.then(() => this.#onPtyExit(pty));
		audit(this.layout.audit, { op: "pty_spawn", pid: pty.pid, token });
		const timer = setTimeout(
			() => bound.reject(new Error(`spawned session did not connect within ${SPAWN_TIMEOUT_MS / 1000} s`)),
			SPAWN_TIMEOUT_MS,
		);
		try {
			const sessionId = await bound.promise;
			if (plan !== undefined) {
				const l = this.#get(sessionId);
				const modes = await this.#call(l, { type: "x_mode_get" });
				const active = JSON.stringify(modes ?? {}).includes('"plan":{"status":"active"');
				if (active !== plan) await this.#call(l, { type: "x_mode_set", mode: "plan", action: plan ? "enter" : "exit" });
			}
			return sessionId;
		} catch (e) {
			// What omp showed instead of connecting (a dialog, an error) is the only clue; keep its tail.
			const screen = await pty.screen().catch(() => "");
			audit(this.layout.audit, { op: "pty_spawn_failed", pid: pty.pid, error: errMsg(e), screen: screen.trimEnd().split("\n").slice(-15) });
			await pty.stop();
			throw e;
		} finally {
			clearTimeout(timer);
			this.#spawns.delete(token);
			this.#scheduleGrace();
		}
	}

	#onPtyExit(pty: PtyChild): void {
		audit(this.layout.audit, { op: "pty_exit", pid: pty.pid });
		for (const l of this.#live.values()) {
			if (l.pty !== pty) continue;
			l.pty = undefined;
			if (!l.ext) {
				this.#live.delete(l.sessionId);
				this.#gone(l, "omp process exited");
			}
			if (!this.#stopping) this.#notifyAttached(l, `session ${l.sessionId} exited`);
		}
		this.#scheduleGrace();
		this.#checkDrain();
	}

	/**
	 * The conversation path (§4.1): delivers `text` and waits up to MAX_WAIT_MS for the run to leave `running`.
	 * While omp shows an ask dialog, the text is typed into the dialog as the answer instead. While a plan review
	 * is open, text requests changes and approve:true approves (keep, compact or execute).
	 */
	async #message(a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		const chat = String(a.chat);
		const ask = l.pendingUi.find((p) => p.kind === "screen_prompt");
		const review = l.pendingUi.find((p) => p.kind === "plan_review");
		let runId: number;
		if (review) {
			const act = planActionOf(a, chat);
			await this.#answer({ sessionId: l.sessionId, requestId: review.requestId, value: { choice: act.choice, feedback: act.feedback } });
			this.#signal(l, { t: "message", mode: "prompt", chat });
			l.runChat = chat;
			runId = l.run.runId;
			this.#log(l, act.notice);
		} else if (a.approve !== undefined) {
			throw new Error("approve applies only while a plan review is pending");
		} else if (ask) {
			await this.#answer({ sessionId: l.sessionId, requestId: ask.requestId, value: `${String(a.text)}\r` });
			l.runChat = chat;
			runId = l.run.runId;
		} else {
			runId = ((await this.#send({ ...a, mode: a.mode ?? "prompt" })) as { runId: number }).runId;
		}
		const v = { ...((await this.#status({ sessionId: l.sessionId, runId, wait_ms: MAX_WAIT_MS })) as RunView), ...this.#continuedNote(a.sessionId, l.sessionId) };
		return v.state === "running" ? { ...v, next: `call status with runId ${runId} (wait_ms up to ${MAX_WAIT_MS}) for the reply` } : v;
	}

	/** Claude's messages enter omp's transcript as the user prompt, labelled with the chat (§3). */
	async #send(a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		const mode = String(a.mode ?? "prompt") as DeliveryMode;
		const chat = typeof a.chat === "string" ? a.chat : undefined;
		const text = chat ? `[Claude · chat ${chat}] ${String(a.text)}` : String(a.text);
		// The run starts (or is joined) when the message is accepted, before omp reports anything.
		this.#signal(l, { t: "message", mode, chat });
		if (chat) l.runChat = chat;
		const runId = l.run.runId;
		if (l.ext) {
			await this.#call(l, { type: "x_deliver", message: text, mode });
			return { delivered: true, mode, runId, ...this.#continuedNote(a.sessionId, l.sessionId) };
		}
		await this.#typeInto(l, text);
		return { delivered: true, mode: "prompt", routed: "pty", runId, ...this.#continuedNote(a.sessionId, l.sessionId) };
	}

	/** A one-line, display-only entry persisted in the session transcript (kept out of the model's context). */
	#log(l: Live, text: string): void {
		if (!l.ext) return;
		try {
			this.#sendCmd(l, { type: "x_log", text });
		} catch {
			// Extension went away between the check and the send; nothing to show.
		}
	}

	async #control(a: Record<string, unknown>): Promise<unknown> {
		if (a.action === "settings") return applySettings(a.settings as SettingsRequest | undefined);
		const l = this.#get(a.sessionId);
		switch (a.action) {
			case "abort":
				await this.#call(l, { type: "abort" });
				return { ok: true };
			case "abort_and_prompt":
				await this.#call(l, { type: "abort_and_prompt", message: String(a.text) });
				return { ok: true };
			case "model":
				await this.#call(l, {
					type: "set_model",
					provider: String(a.provider),
					modelId: String(a.modelId),
					thinkingLevel: a.thinkingLevel as string | undefined,
				});
				return { ok: true };
			case "thinking":
				await this.#call(l, { type: "set_thinking_level", level: String(a.level) });
				return { ok: true };
			case "mode":
				// Contract: args arrive as {action:"mode", mode, modeAction, objective?}; the inner action is `modeAction`.
				await this.#call(l, {
					type: "x_mode_set",
					mode: String(a.mode),
					action: String(a.modeAction),
					objective: a.objective as string | undefined,
				});
				return { ok: true };
			case "compact":
				await this.#call(l, { type: "compact", customInstructions: a.instructions as string | undefined });
				return { ok: true };
			case "command":
				return this.#command(l, String(a.text));
			case "screen":
				return this.#screen(l);
			default:
				throw new Error(`unknown control action ${String(a.action)}`);
		}
	}

	/** Runs a slash command: extension first, then wrapper/PTY/tmux, then an editor-text handoff. */
	async #command(l: Live, text: string): Promise<unknown> {
		if (l.ext) {
			try {
				await this.#call(l, { type: "x_run_command", text });
				return { routed: "extension" };
			} catch (e) {
				if (!(e instanceof Unsupported)) throw e;
			}
		}
		if (this.#target(l)) {
			await this.#typeInto(l, text);
			return { routed: this.#routeName(l) };
		}
		await this.#call(l, { type: "x_set_editor_text", text });
		return { routed: "assisted", note: "text placed in the editor; press Enter in the session window" };
	}

	#routeName(l: Live): string {
		if (l.wrapSock) return "wrapper";
		return l.pty ? "pty" : "multiplexer";
	}

	async #typeInto(l: Live, text: string): Promise<void> {
		const target = this.#target(l);
		if (!target) throw new Error("session has no wrapper, PTY or tmux pane to type into");
		const read = (t: TypeTarget) => (t.inputScreen ? t.inputScreen() : t.screen());
		const r = await expectThenType(target, PROMPT_RE, `${CLEAR_LINE}${text}`, ANSWER_TIMEOUT_MS, true, read);
		if (r.ok) return;
		const tail = (await target.screen()).split("\n").slice(-ERROR_SCREEN_LINES).join("\n");
		throw new Error(`prompt not ready; screen (last ${ERROR_SCREEN_LINES} lines):\n${tail}`);
	}

	async #screen(l: Live): Promise<string> {
		const target = this.#target(l);
		if (target) return target.screen();
		return String(await this.#call(l, { type: "x_screen" }));
	}

	async #events(chat: string, a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		const cursor = typeof a.cursor === "number" ? a.cursor : this.chats.cursor(chat, l.sessionId);
		const wait = Math.min(typeof a.wait_ms === "number" ? a.wait_ms : 0, MAX_WAIT_MS);
		if (l.ring.latest <= cursor && wait > 0) await l.ring.waitAfter(cursor, wait);
		const full = a.detail === "full";
		const pendingUi = capValue(l.pendingUi, 2048, 20).value as PendingUi[];
		const envelopeBytes = Buffer.byteLength(JSON.stringify({ sessionId: l.sessionId, cursor: 0, events: [], more: false, pendingUi }));
		const page = pageEvents(l.ring.since(cursor), full, EVENTS_BUDGET_BYTES - envelopeBytes - 2048);
		const next = page.cursor ?? cursor;
		this.chats.setCursor(chat, l.sessionId, next);
		return { sessionId: l.sessionId, cursor: next, events: page.events, more: page.more, pendingUi };
	}

	/**
	 * Answers a pending dialog. `ask` dialogs take `value` as raw keys (`\r` = Enter) and are typed only
	 * after the screen still shows the prompt line captured when the dialog opened.
	 */
	async #answer(a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		const requestId = String(a.requestId);
		const value = String(a.value);
		const ui = l.pendingUi.find((p) => p.requestId === requestId);
		if (!ui) throw new Error(`no pending request ${requestId}`);
		if (ui.kind === "plan_review") {
			// Validated below: a non-string choice is rejected before it reaches the extension.
			const spec = typeof a.value === "string" ? { choice: a.value } : (a.value as PlanAnswer);
			if (typeof spec.choice !== "string") throw new Error("plan answer needs a choice");
			await this.#call(l, { type: "x_plan_resolve", reviewId: requestId, choice: spec.choice, feedback: spec.feedback, role: spec.role });
		} else if (ui.kind === "screen_prompt") {
			const target = this.#target(l);
			if (!target) throw new Error("ask dialog needs a wrapper, PTY or tmux pane; answer in the session window");
			const last = ui.screen.split("\n").map((s) => s.trim()).filter(Boolean).pop();
			if (!last) throw new Error("ask dialog screen was not captured; answer in the session window");
			const r = await expectThenType(target, new RegExp(escapeRe(last)), value, ANSWER_TIMEOUT_MS, false);
			if (!r.ok) throw new Error(`ask dialog is no longer on screen; nothing typed. screen (last ${ERROR_SCREEN_LINES} lines):\n${r.screen.split("\n").slice(-ERROR_SCREEN_LINES).join("\n")}`);
		} else {
			throw new Error(`answering ${ui.kind} dialogs is not supported; respond in the session window`);
		}
		l.pendingUi = l.pendingUi.filter((p) => p !== ui);
		this.#signal(l, { t: "pending", pending: l.pendingUi });
		return { answered: true };
	}

	/** list/read come from transcript artifacts (live, spawned and stored); message/cancel steer the main agent. */
	async #agents(a: Record<string, unknown>): Promise<unknown> {
		const sid = String(a.sessionId);
		if (a.action === "list" || a.action === "read") return this.#artifacts(a, sid);
		if (sid !== "*") return this.#agentAction(this.#get(sid), a);
		const results: { sessionId: string; data?: unknown; error?: string }[] = [];
		for (const l of [...this.#live.values()].filter((x) => x.ext)) {
			try {
				results.push({ sessionId: l.sessionId, data: await this.#agentAction(l, a) });
			} catch (e) {
				results.push({ sessionId: l.sessionId, error: errMsg(e) });
			}
		}
		return results;
	}

	async #artifacts(a: Record<string, unknown>, sid: string): Promise<unknown> {
		if (sid === "*") throw new Error("list/read need one sessionId");
		const file = await this.#sessionFile(sid);
		if (a.action === "list") return listSubagents(file);
		if (typeof a.agentId !== "string") throw new Error("read needs an agentId");
		return readSubagent(file, a.agentId, typeof a.fromByte === "number" ? a.fromByte : 0);
	}

	async #sessionFile(sid: string): Promise<string | undefined> {
		const l = this.#live.get(sid);
		if (l) return l.sessionFile;
		const s = (await scanStored()).find((x) => x.sessionId === sid);
		if (!s) throw new Error(`no session ${sid}`);
		return s.sessionFile;
	}

	async #agentAction(l: Live, a: Record<string, unknown>): Promise<unknown> {
		const id = a.agentId === undefined ? undefined : String(a.agentId);
		switch (a.action) {
			case "message": {
				if (!id || id === "*") throw new Error("message needs one subagent agentId");
				return this.#viaAgent(
					l,
					`Subagent ${id}: write agent://${id} with exactly this text, then reply "done":\n${String(a.text)}`,
				);
			}
			case "cancel": {
				if (!id) throw new Error('cancel needs an agentId or "*"');
				const ids = id === "*" ? listSubagents(l.sessionFile).map((s) => s.agentId) : [id];
				if (ids.length === 0) return { reach: "viaAgent", delivered: false, requested: [] };
				const targets = ids.map((i) => `proc://${i}/kill`).join(", ");
				return { ...(await this.#viaAgent(l, `Cancel subagent(s): run ${targets} with empty content.`)), requested: ids };
			}
			default:
				throw new Error(`unknown agents action ${String(a.action)}`);
		}
	}

	/** Asks the main agent to act on a subagent; the extension cannot reach subagents directly. */
	async #viaAgent(l: Live, text: string): Promise<{ reach: Reach; delivered: boolean }> {
		await this.#call(l, { type: "x_deliver", message: text, mode: "steer" });
		return { reach: "viaAgent", delivered: true };
	}

	/** Forwards an omp RPC command as-is. `bash` is refused: shell commands run only through `exec`, in the daemon. */
	#rpcRaw(a: Record<string, unknown>): Promise<unknown> {
		const frame = a.frame as RawCommand;
		if (frame.type === "bash") throw new Error("bash runs only through the exec op");
		return this.#call(this.#get(a.sessionId), frame);
	}

	async #exec(a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		if (a.kind === "tool") throw new Error("exec kind tool needs upstream invoke_tool; not available");
		if (a.kind !== "bash") throw new Error(`unknown exec kind ${String(a.kind)}`);
		if (typeof a.jobId === "string") return this.#jobs.fetch(l.sessionId, a.jobId);
		const cwd = resolveInside(l.cwd, typeof a.cwd === "string" ? a.cwd : ".");
		return this.#jobs.run(l.sessionId, cwd, String(a.command));
	}

	async #link(a: Record<string, unknown>): Promise<unknown> {
		const l = this.#get(a.sessionId);
		const r = await collabLink(this.#ompBin(), { pid: l.pid, sessionId: l.sessionId, view: a.access !== "control" });
		l.collabInstanceId = r.instanceId;
		return r.link;
	}

	// ─── helpers ────────────────────────────────────────────────────────────

	#get(sessionId: unknown): Live {
		if (typeof sessionId !== "string") throw new Error("sessionId required");
		const l = this.#live.get(this.#resolve(sessionId));
		if (!l) throw new Error(`no live session ${sessionId}`);
		return l;
	}

	/** Follows continuation aliases to the session's current id (stops at the first live id). */
	#resolve(sessionId: string): string {
		let id = sessionId;
		for (let i = 0; i < 100 && !this.#live.has(id); i++) {
			const next = this.#aliases.get(id);
			if (next === undefined) break;
			id = next;
		}
		return id;
	}

	/** `{continuedIn, note}` when `asked` is an older id of the session now called `current`. */
	#continuedNote(asked: unknown, current: string): { continuedIn?: string; note?: string } {
		return typeof asked === "string" && asked !== current ? { continuedIn: current, note: `continued in ${current}` } : {};
	}

	/** A non-spawned session whose extension left within REATTACH_WINDOW_MS from process `pid`. */
	#detachedByPid(pid: number | undefined): Live | undefined {
		if (pid === undefined) return undefined;
		const now = Date.now();
		for (const x of this.#live.values()) {
			if (!x.ext && !x.pty && x.pid === pid && x.detachedAt !== undefined && now - x.detachedAt <= REATTACH_WINDOW_MS) return x;
		}
		return undefined;
	}

	/**
	 * The session goes on under `newId` (plan execute, fork, /new, extension reload). Runs, cursors, chats and the
	 * event ring stay on the same Live, so run ids carry over; the old id keeps resolving to it.
	 */
	#continue(l: Live, newId: string): void {
		const old = l.sessionId;
		if (newId === old) return;
		this.#live.delete(old);
		l.sessionId = newId;
		this.#live.set(newId, l);
		this.#aliases.delete(newId);
		this.#aliases.set(old, newId);
		for (const [k, v] of this.#aliases) if (v === old) this.#aliases.set(k, newId);
		l.continuedFrom = [...(l.continuedFrom ?? []), old];
		this.chats.renameSession(old, newId);
		audit(this.layout.audit, { op: "session_continued", from: old, to: newId, pid: l.pid });
		this.#notifyAttached(l, `session ${old} continued in ${newId}`);
	}

	/** The run view of a live session, or of one that ended (kept so `status` can report `failed`). */
	#runView(asked: unknown): RunView & { sessionId: string } {
		if (typeof asked !== "string") throw new Error("sessionId required");
		const sessionId = this.#resolve(asked);
		const l = this.#live.get(sessionId);
		// Fold the clock in first, so the audited state never lags what status reports.
		if (l) this.#signal(l, { t: "tick" });
		const facts = l?.run ?? this.#ended.get(sessionId);
		if (!facts) throw new Error(`no live session ${sessionId}`);
		const v = view(facts, Date.now());
		return v.state === "waiting" && l ? { sessionId, ...v, howToAnswer: describePending(l.pendingUi) } : { sessionId, ...v };
	}

	/**
	 * Run state per SPEC §4.2. With `runId`, a reply is returned only if it ends that run; an older run gets a
	 * superseded note instead. `wait_ms` long-polls until the state is no longer `running`.
	 */
	async #status(a: Record<string, unknown>): Promise<unknown> {
		const wait = Math.min(typeof a.wait_ms === "number" ? a.wait_ms : 0, MAX_WAIT_MS);
		const want = typeof a.runId === "number" ? a.runId : undefined;
		const end = Date.now() + wait;
		for (;;) {
			// Resolve on every poll: the session may continue under a new id while we wait.
			const v = this.#runView(a.sessionId);
			const cont = this.#continuedNote(a.sessionId, v.sessionId);
			const mismatch = want !== undefined && want !== v.runId;
			if (mismatch || v.state !== "running" || Date.now() >= end) {
				if (!mismatch) {
					const l = this.#live.get(v.sessionId);
					const last = want === undefined && v.reply === undefined ? (l?.lastCompleted ?? (l?.sessionFile ? lastTurnFromTranscript(l.sessionFile) : undefined)) : undefined;
					return last ? { ...v, lastCompleted: last, ...cont } : { ...v, ...cont };
				}
				const { reply: _r, subagentNote: _n, ...rest } = v;
				const note = want < v.runId ? `run ${want} was superseded by run ${v.runId}` : `run ${want} has not started`;
				return { ...rest, requestedRunId: want, note: cont.note ? `${note}; ${cont.note}` : note, ...(cont.continuedIn ? { continuedIn: cont.continuedIn } : {}) };
			}
			await Bun.sleep(250);
		}
	}

	/** Folds a signal into the session's run, audits each state change, and watches transcripts while a run is open. */
	#signal(l: Live, sig: RunSignal): void {
		const now = Date.now();
		l.run = step(l.run, sig, now);
		const v = view(l.run, now);
		if (v.state !== l.runState || (v.stale === true) !== l.runStale) {
			audit(this.layout.audit, {
				op: "run_state", sessionId: l.sessionId, runId: v.runId, from: l.runState, state: v.state, signal: sig.t,
				liveSubagents: v.liveSubagents, ...(v.stale ? { stale: true } : {}), ...(v.failure ? { failure: v.failure } : {}),
			});
			if (v.state === "completed" && l.runState !== "completed") {
				l.lastCompleted = { runId: v.runId, startedBy: l.run.startedBy ?? "window", reply: v.reply, at: now };
			}
			if (v.state === "completed" && l.runState !== "completed" && l.runChat) {
				this.#log(l, `→ sent to Claude (chat ${l.runChat}), run ${v.runId}`);
				l.runChat = undefined;
			}
			l.runState = v.state;
			l.runStale = v.stale === true;
		}
		if (v.state === "completed" || l.run.failure?.kind === "process") this.#unwatch(l);
		else this.#watch(l);
	}

	/** fs.watch on the session folder drives scans; the 1 s timer ticks the settle window and scans when watch failed. */
	#watch(l: Live): void {
		if (l.watch || this.#stopping) return;
		const w: RunWatch = { memo: new Map(), mainSize: -1, timer: setInterval(() => (w.watcher ? this.#signal(l, { t: "tick" }) : this.#scan(l)), 1000) };
		l.watch = w;
		if (l.sessionFile) {
			try {
				w.watcher = fsWatch(dirname(l.sessionFile), { recursive: true }, () => this.#scan(l));
				w.watcher.on("error", () => {
					w.watcher?.close();
					w.watcher = undefined;
				});
			} catch {
				w.watcher = undefined;
			}
		}
		this.#scan(l);
	}

	#unwatch(l: Live): void {
		if (!l.watch) return;
		clearInterval(l.watch.timer);
		l.watch.watcher?.close();
		l.watch = undefined;
	}

	#scan(l: Live): void {
		const w = l.watch;
		if (!w) return;
		const now = Date.now();
		if (l.sessionFile) {
			let size = -1;
			try {
				size = statSync(l.sessionFile).size;
			} catch {}
			const grew = w.mainSize >= 0 && size !== w.mainSize;
			w.mainSize = size;
			if (grew) l.run = step(l.run, { t: "activity" }, now);
		}
		this.#signal(l, { t: "subagents", subagents: scanSubagents(l.sessionFile, w.memo, now) });
	}

	/** The session's process is gone for good: fail its run and keep the view for `status`. */
	#gone(l: Live, message: string): void {
		this.#signal(l, { t: "process_gone", message });
		this.#unwatch(l);
		this.#ended.set(l.sessionId, l.run);
		if (this.#ended.size > 50) this.#ended.delete(this.#ended.keys().next().value as string);
	}

	/** Best route for typing and screen reads: wrapper > PTY > tmux. */
	#target(l: Live): TypeTarget | undefined {
		if (l.wrapSock) return new WrapTarget(l.wrapSock);
		if (l.pty) return l.pty;
		if (l.tmuxPane) return new TmuxPane(l.tmuxPane, l.tmuxSocket);
		return undefined;
	}
	/** Injects the remote runtime; the `remote` op delegates to it. */
	attachRemote(remote: RemoteAdmin): void {
		this.#remote = remote;
		this.#scheduleGrace();
	}

	/** Operator notice to every live omp session and every chat attached to one. */
	notifyAll(text: string): void {
		for (const l of this.#live.values()) {
			if (l.ext) this.#sendCmd(l, { type: "x_notice", text });
			this.#notifyAttached(l, text);
		}
	}

	/** Appends one audit record to the daemon audit log. */
	auditEntry(entry: Record<string, unknown>): void {
		audit(this.layout.audit, entry);
	}

	#notifyAttached(l: Live, text: string, requestId?: string): void {
		for (const c of l.attached) this.chats.notify(c, { from: "daemon", sessionId: l.sessionId, text, requestId });
	}

	#notifyChanged(l: Live): void {
		l.ext?.wire.send({ t: "attach_changed", attachedChats: [...l.attached] });
	}

	/** Fire-and-forget: no reply is awaited (used when the extension is about to exit). */
	#sendCmd(l: Live, cmd: Command | RawCommand): void {
		if (!l.ext) throw new Error(`session ${l.sessionId} extension not connected`);
		l.ext.wire.send({ t: "cmd", id: randomUUID(), cmd });
	}

	async #call(l: Live, cmd: Command | RawCommand): Promise<unknown> {
		if (!l.ext) throw new Error(`session ${l.sessionId} extension not connected`);
		const id = randomUUID();
		const d = Promise.withResolvers<ExtRes>();
		l.replies.set(id, d);
		l.ext.wire.send({ t: "cmd", id, cmd });
		const timer = setTimeout(() => {
			l.replies.delete(id);
			d.reject(new Error("extension did not reply"));
		}, CALL_TIMEOUT_MS);
		try {
			const r = await d.promise;
			if (!r.success) throw r.unsupported ? new Unsupported(r.error) : new Error(r.error);
			return r.data;
		} finally {
			clearTimeout(timer);
		}
	}

	#info(l: Live): SessionInfo {
		return {
			sessionId: l.sessionId,
			sessionFile: l.sessionFile,
			cwd: l.cwd,
			title: l.title,
			name: l.name,
			kind: l.pty ? "spawned" : "live",
			pid: l.pid,
			busy: l.busy,
			pendingUi: l.pendingUi,
			attachedChats: [...l.attached],
			capabilities: this.#caps(l),
			collabInstanceId: l.collabInstanceId,
			tmuxPane: l.tmuxPane,
		};
	}

	#caps(l: Live | undefined): Capabilities {
		if (!l) {
			return {
				kind: "stored",
				prompt: "unsupported",
				runCommand: "unsupported",
				planReview: "unsupported",
				dialogs: "unsupported",
				invokeTool: "unsupported",
				screen: "unsupported",
				subagents: "native",
				notes: ["resume with sessions open + resume to control"],
			};
		}
		const connected = l.ext !== undefined;
		const wrapped = l.wrapSock !== undefined;
		const multiplexed: Reach = l.tmuxPane ? "multiplexer" : "unsupported";
		const fallback: Reach = wrapped ? "wrapper" : l.pty ? "pty" : multiplexed;
		const notes: string[] = [];
		if (!connected) notes.push("extension disconnected; only wrapper/PTY/tmux routes are available");
		if (!connected && fallback === "unsupported") notes.push("open via sessions takeover for full control");
		notes.push("dialogs other than ask and plan review must be answered in the session window");
		return {
			kind: l.pty ? "spawned" : "live",
			prompt: connected ? "native" : fallback,
			runCommand: connected ? (wrapped ? "wrapper" : l.pty ? "pty" : l.tmuxPane ? "multiplexer" : "assisted") : fallback,
			planReview: connected ? "native" : "unsupported",
			dialogs: fallback,
			invokeTool: "unsupported",
			screen: fallback,
			subagents: connected ? "viaAgent" : "native",
			notes,
		};
	}
}

function newLive(sessionId: string, cwd: string): Live {
	return { sessionId, cwd, busy: null, pendingUi: [], attached: new Set(), ring: new EventRing(), replies: new Map(), run: initialFacts(Date.now()), runState: "completed", runStale: false };
}

/** Extra-tool actions shown in the session transcript (§3); the conversation tools and pure reads are not. */
function isExtraAction(op: string, args: Record<string, unknown>): boolean {
	if (op === "sessions") return args.action === "takeover";
	if (op === "control") return args.action !== "screen" && args.modeAction !== "get";
	if (op === "agents") return args.action === "message" || args.action === "cancel";
	return ["exec", "answer", "link", "rpc_raw"].includes(op);
}

/** The call's arguments without routing fields, as one short line. */
function shortArgs(args: Record<string, unknown>): string {
	const { chat: _c, sessionId: _s, ...rest } = args;
	const s = JSON.stringify(rest);
	return s.length > 120 ? `${s.slice(0, 120)}…` : s;
}

/** Plain text of an `ask` tool call: its form HTML without tags, or its question fields; capped. */
function questionText(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const o = args as Record<string, unknown>;
	const raw = typeof o.html === "string" ? o.html : typeof o.question === "string" ? o.question : JSON.stringify(o.questions ?? "");
	const text = raw.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
	return text ? text.slice(0, 1200) : undefined;
}

/** What each pending request asks, in plain words, and how to answer it. */
function describePending(pending: PendingUi[]): string[] {
	return pending.map((p) => {
		switch (p.kind) {
			case "plan_review": {
				const others = p.choices.filter((c) => !c.disabled && !["keep", "compact", "execute", "refine"].includes(c.id)).map((c) => `"${c.id}"`);
				return `omp wrote a plan${p.title ? ` "${p.title}"` : ""}${p.planPath ? ` at ${p.planPath}` : ""} and waits for approval. Reply with message: text to request changes, or approve:true to approve (how: keep (default), compact or execute).${others.length ? ` Other choices (${others.join(", ")}) need the answer tool, requestId ${p.requestId}, which needs the user's approval each time.` : ""}`;
			}
			case "screen_prompt": {
				const q = p.question ?? p.screen.split("\n").map((s) => s.trim()).filter(Boolean).slice(-6).join(" / ");
				return `omp asks: ${q || "(question not captured)"}. Reply with message; your text is typed into the dialog and submitted.`;
			}
			default:
				return `omp shows a ${p.kind} dialog (requestId ${p.requestId}); answer it in the omp window.`;
		}
	});
}

/** The run signal an extension event carries; anything else is plain activity. */
function runSignalOf(ev: SessionEvent): RunSignal {
	const o = ev as Record<string, unknown>;
	// Our own display-only notice rows (x_log, attach/detach) are not omp activity: they must not reopen a run.
	if ((o.message as { customType?: unknown } | undefined)?.customType === "oh-my-claude") return { t: "tick" };
	switch (ev.type) {
		case "busy":
			return { t: "busy", busy: o.busy === true };
		case "agent_end": {
			// Intermediate agent_end (isTerminal false) is activity only; the busy event marks the real end.
			if (o.isTerminal === false) return { t: "activity" };
			type Msg = { role?: string; stopReason?: string; errorMessage?: string; content?: unknown };
			const last = ((o.messages as Msg[] | undefined) ?? []).findLast((m) => m.role === "assistant");
			const text = Array.isArray(last?.content)
				? (last.content as { type?: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text ?? "").join("")
				: undefined;
			return { t: "agent_end", text, stopReason: last?.stopReason, errorMessage: last?.errorMessage };
		}
		case "auto_retry_end":
			return o.success === false ? { t: "retry_failed", message: String(o.finalError ?? "retries exhausted") } : { t: "activity" };
		default:
			return { t: "activity" };
	}
}

interface RestoreEntry {
	sessionId: string;
	cwd: string;
	attached: string[];
	planReview: boolean;
}

function defaultCode(): { loaded: string; onDisk: () => string } {
	const loaded = codeHash();
	return { loaded, onDisk: () => codeHash() };
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

