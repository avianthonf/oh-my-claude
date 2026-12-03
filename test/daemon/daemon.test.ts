import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Running, readOrCreateToken, startDaemon } from "../../src/daemon/main.ts";
import { Daemon, HelloRejected } from "../../src/daemon/state.ts";
import { defaultRemote, writeRemote } from "../../src/remote/config.ts";
import {
	type ClientFrame,
	encode,
	type HelloFrame,
	LineDecoder,
	PROTOCOL_VERSION,
	paths,
} from "../../src/protocol.ts";

/** Shape of the `events` op result this file reads; the daemon produces it, so the cast is at a trusted boundary. */
interface EventsData {
	cursor: number;
	events: { ev: { type: string; message?: { content: { text: string }[] } } }[];
}

const roots: string[] = [];
const running: Running[] = [];

function newRoot(): string {
	const root = mkdtempSync("/tmp/omc-");
	roots.push(root);
	return root;
}

afterEach(async () => {
	for (const r of running.splice(0)) {
		await r.daemon.shutdown();
		await r.done;
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Conn {
	send(frame: unknown): void;
	next(): Promise<unknown>;
	closed: Promise<void>;
	end(): void;
}

/** JSONL client over the daemon's unix socket. Writes queue until the socket accepts them. */
async function connect(path: string): Promise<Conn> {
	const frames: unknown[] = [];
	const waiters: ((f: unknown) => void)[] = [];
	const dec = new LineDecoder();
	const txt = new TextDecoder();
	const closed = Promise.withResolvers<void>();
	const out: Uint8Array[] = [];
	let sock: { write(b: Uint8Array): number; end(): void } | undefined;
	const flush = () => {
		while (out.length > 0 && sock) {
			const head = out[0] as Uint8Array;
			const n = sock.write(head);
			if (n < head.length) {
				out[0] = head.subarray(Math.max(n, 0));
				return;
			}
			out.shift();
		}
	};
	sock = await Bun.connect({
		unix: path,
		socket: {
			data(_s, bytes) {
				for (const f of dec.push(txt.decode(bytes))) {
					const w = waiters.shift();
					if (w) w(f);
					else frames.push(f);
				}
			},
			drain() {
				flush();
			},
			close() {
				closed.resolve();
			},
			error() {
				closed.resolve();
			},
		},
	});
	return {
		send(frame) {
			out.push(new TextEncoder().encode(encode(frame)));
			flush();
		},
		next: () => (frames.length > 0 ? Promise.resolve(frames.shift()) : new Promise((r) => waiters.push(r))),
		closed: closed.promise,
		end: () => sock?.end(),
	};
}

function start(root: string, graceMs = 60_000): Running {
	const r = startDaemon({ root, graceMs });
	if (!r) throw new Error("daemon lock already held");
	running.push(r);
	return r;
}

function hello(sessionId: string, cwd: string): HelloFrame {
	return { t: "hello", proto: PROTOCOL_VERSION, pid: process.pid, sessionId, cwd, reach: {} };
}

describe("single instance", () => {
	test("second daemon on the same root gets no lock", () => {
		const root = newRoot();
		start(root);
		expect(startDaemon({ root, graceMs: 60_000 })).toBeNull();
	});
});

describe("client auth", () => {
	test("wrong token is disconnected; right token gets a result envelope", async () => {
		const root = newRoot();
		start(root);
		const layout = paths(root);
		const token = readOrCreateToken(layout.secrets);

		const bad = await connect(layout.socket);
		bad.send({ t: "client", proto: PROTOCOL_VERSION, token: "not-the-token" });
		await bad.closed;

		const good = await connect(layout.socket);
		good.send({ t: "client", proto: PROTOCOL_VERSION, token });
		good.send({ t: "call", id: "1", chat: "c1", op: "events", args: { sessionId: "nope" } });
		const frame = (await good.next()) as ClientFrame;
		expect(frame.t).toBe("result");
		expect(frame.id).toBe("1");
		expect(frame.envelope.ok).toBe(false);
		expect(frame.envelope.error).toContain("nope");
		good.end();
	});
});

describe("event cursor long-poll", () => {
	test("a waiting events call returns as soon as a newer event arrives", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000);
		daemon.attachExt(hello("s1", "/"), { send() {} });

		const first = await daemon.handle({ t: "call", id: "a", chat: "c", op: "events", args: { sessionId: "s1" } });
		expect(first.ok).toBe(true);
		const cursor = (first.data as EventsData).cursor;

		// The waiter registers synchronously inside handle(); the event pushed next wakes it.
		const pending = daemon.handle({
			t: "call",
			id: "b",
			chat: "c",
			op: "events",
			args: { sessionId: "s1", cursor, wait_ms: 5000, detail: "full" },
		});
		daemon.onExtFrame("s1", { t: "evt", seq: 1, ev: { type: "busy", busy: true } });
		const res = await pending;
		const data = res.data as EventsData;
		expect(data.events.map((e) => e.ev.type)).toEqual(["busy"]);
		await daemon.shutdown();
	});
});

describe("grace shutdown", () => {
	test("undelivered inbox survives shutdown and the next start", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		// graceMs 0: with no sessions and no clients the daemon shuts itself down straight away.
		const first = new Daemon(layout, 0);
		first.chats.notify("chatA", { from: "daemon", text: "pending note" });
		await first.done;

		const second = new Daemon(layout, 60_000);
		const items = second.chats.drain("chatA");
		expect(items.map((i) => i.text)).toEqual(["pending note"]);
		await second.shutdown();
	});
});

describe("large frames", () => {
	test("a >1 MB event crosses the socket field-capped to a client", async () => {
		const root = newRoot();
		start(root);
		const layout = paths(root);
		const token = readOrCreateToken(layout.secrets);
		const big = "x".repeat(1_500_000);

		const ext = await connect(layout.socket);
		ext.send(hello("big", "/tmp"));
		await ext.next();
		ext.send({ t: "evt", seq: 1, ev: { type: "message_end", message: { content: [{ type: "text", text: big }] } } });

		const cli = await connect(layout.socket);
		cli.send({ t: "client", proto: PROTOCOL_VERSION, token });
		cli.send({ t: "call", id: "1", chat: "c1", op: "events", args: { sessionId: "big", cursor: 0, wait_ms: 5000, detail: "full" } });
		const frame = (await cli.next()) as ClientFrame;
		expect(frame.envelope.ok).toBe(true);
		const data = frame.envelope.data as EventsData;
		const text = data.events[0]?.ev.message?.content[0]?.text ?? "";
		expect((data.events[0]?.ev as { truncated?: boolean } | undefined)?.truncated).toBe(true);
		expect(text.startsWith("x".repeat(8192))).toBe(true);
		expect(text).toContain("…[truncated");
		ext.end();
		cli.end();
	});
});

describe("grace shutdown vs remote", () => {
	const saved = process.env.OMC_TSNET_BIN;
	afterEach(() => {
		if (saved === undefined) delete process.env.OMC_TSNET_BIN;
		else process.env.OMC_TSNET_BIN = saved;
	});

	/** Fake omc-tsnet: logs each spawn, reports needs_login, then stays alive until stdin closes. */
	function fakeSidecar(root: string): string {
		const spawnLog = join(root, "spawns.log");
		const bin = join(root, "fake-omc-tsnet");
		writeFileSync(
			bin,
			`#!/bin/sh\necho spawn >> '${spawnLog}'\necho '{"event":"needs_login","authURL":"https://login.example/a"}'\ncat >/dev/null\n`,
		);
		chmodSync(bin, 0o755);
		process.env.OMC_TSNET_BIN = bin;
		return spawnLog;
	}

	test("disabled remote still shuts the daemon down after grace", async () => {
		const root = mkdtempSync("/tmp/omc-");
		roots.push(root);
		const spawnLog = fakeSidecar(root);
		const r = startDaemon({ root, graceMs: 0 });
		if (!r) throw new Error("daemon did not start");
		await r.done;
		expect(() => readFileSync(spawnLog, "utf8")).toThrow();
	});

	test("enabled remote with no sessions or clients shuts down after grace and stops the sidecar", async () => {
		const root = mkdtempSync("/tmp/omc-");
		roots.push(root);
		const pidFile = join(root, "sidecar.pid");
		const bin = join(root, "fake-omc-tsnet");
		writeFileSync(bin, `#!/bin/sh\necho $$ > '${pidFile}'\necho '{"event":"needs_login","authURL":"https://login.example/a"}'\ncat >/dev/null\n`);
		chmodSync(bin, 0o755);
		process.env.OMC_TSNET_BIN = bin;
		mkdirSync(paths(root).state, { recursive: true, mode: 0o700 });
		writeRemote(paths(root).state, { ...defaultRemote(), enabled: true });
		const r = startDaemon({ root, graceMs: 2000 });
		if (!r) throw new Error("daemon did not start");
		while (!existsSync(pidFile)) await Bun.sleep(5);
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		await r.done;
		let alive = true;
		for (let i = 0; i < 100 && alive; i++) {
			try {
				process.kill(pid, 0);
				await Bun.sleep(20);
			} catch {
				alive = false;
			}
		}
		expect(alive).toBe(false);
	});

	test("a connected CLI client holds the daemon up during needs_login until it disconnects", async () => {
		const root = mkdtempSync("/tmp/omc-");
		roots.push(root);
		fakeSidecar(root);
		mkdirSync(paths(root).state, { recursive: true, mode: 0o700 });
		writeRemote(paths(root).state, { ...defaultRemote(), enabled: true });
		const r = startDaemon({ root, graceMs: 20 });
		if (!r) throw new Error("daemon did not start");
		running.push(r);
		const layout = paths(root);
		const token = readOrCreateToken(layout.secrets);
		const cli = await connect(layout.socket);
		cli.send({ t: "client", proto: PROTOCOL_VERSION, token, role: "cli" });
		let exited = false;
		void r.done.then(() => (exited = true));
		await Bun.sleep(150);
		expect(exited).toBe(false);
		cli.end();
		await r.done;
		expect(exited).toBe(true);
	});

	test("an open mcp-role connection with no in-flight call does not hold the daemon", async () => {
		const root = mkdtempSync("/tmp/omc-");
		roots.push(root);
		const r = startDaemon({ root, graceMs: 20 });
		if (!r) throw new Error("daemon did not start");
		running.push(r);
		const layout = paths(root);
		const token = readOrCreateToken(layout.secrets);
		const mcp = await connect(layout.socket);
		mcp.send({ t: "client", proto: PROTOCOL_VERSION, token, role: "mcp" });
		await r.done;
		mcp.end();
	});

	test("a hold keeps the daemon alive until its release runs", async () => {
		const root = mkdtempSync("/tmp/omc-");
		roots.push(root);
		const r = startDaemon({ root, graceMs: 20 });
		if (!r) throw new Error("daemon did not start");
		running.push(r);
		const release = r.daemon.hold();
		let exited = false;
		void r.done.then(() => (exited = true));
		await Bun.sleep(150);
		expect(exited).toBe(false);
		release();
		await r.done;
		expect(exited).toBe(true);
	});
});

describe("plan review notices", () => {
	test("a resolved plan review is retracted from every chat's inbox", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000);
		daemon.attachExt(hello("s1", "/"), { send() {} });
		await daemon.handle({ t: "call", id: "a1", chat: "chatA", op: "sessions", args: { action: "attach", sessionId: "s1" } });
		await daemon.handle({ t: "call", id: "a2", chat: "chatB", op: "sessions", args: { action: "attach", sessionId: "s1" } });
		daemon.onExtFrame("s1", { t: "evt", seq: 1, ev: { type: "plan_review_requested", reviewId: "r1" } });
		expect(daemon.chats.pending().filter((i) => i.requestId === "r1").map((i) => i.chat).sort()).toEqual(["chatA", "chatB"]);

		daemon.onExtFrame("s1", { t: "evt", seq: 2, ev: { type: "plan_review_resolved", reviewId: "r1" } });
		expect(daemon.chats.pending().filter((i) => i.requestId === "r1")).toEqual([]);
		await daemon.shutdown();
	});
});

describe("extension binding", () => {
	test("the live connection wins; a newcomer binds only after the holder disconnects", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000);
		const wireA = { send() {} };
		const wireB = { send() {} };
		daemon.attachExt({ ...hello("s1", "/"), pid: 111 }, wireA);

		expect(() => daemon.attachExt({ ...hello("s1", "/"), pid: 222 }, wireB)).toThrow(
			new HelloRejected("session s1 already attached by pid 111"),
		);
		expect(readFileSync(layout.audit, "utf8")).toContain('"op":"ext_rejected"');
		const listed = await daemon.handle({ t: "call", id: "l", chat: "c", op: "sessions", args: { action: "list" } });
		expect(JSON.stringify(listed.data)).toContain('"pid":111');

		daemon.detachExt("s1", wireA);
		daemon.attachExt({ ...hello("s1", "/"), pid: 222 }, wireB);
		const after = await daemon.handle({ t: "call", id: "m", chat: "c", op: "sessions", args: { action: "list" } });
		expect(JSON.stringify(after.data)).toContain('"pid":222');
		await daemon.shutdown();
	});
});

describe("session continuation", () => {
	const finish = (daemon: Daemon, sid: string, text: string) => {
		daemon.onExtFrame(sid, { t: "evt", seq: 1, ev: { type: "busy", busy: true } });
		daemon.onExtFrame(sid, { t: "evt", seq: 2, ev: { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] } });
		daemon.onExtFrame(sid, { t: "evt", seq: 3, ev: { type: "busy", busy: false } });
	};

	test("a session continuing under a new id mid long-poll keeps the run; the old id answers with continuedIn", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000);
		daemon.attachExt(hello("A", "/"), { send() {} });
		await daemon.handle({ t: "call", id: "a", chat: "chatA", op: "sessions", args: { action: "attach", sessionId: "A" } });
		daemon.onExtFrame("A", { t: "evt", seq: 1, ev: { type: "busy", busy: true } });
		const before = await daemon.handle({ t: "call", id: "s0", chat: "chatA", op: "status", args: { sessionId: "A" } });
		const runId = (before.data as { runId: number }).runId;

		// The status long-poll is in flight on the old id when the session continues (plan execute does this):
		// its first poll runs synchronously inside handle(), before the continuation below.
		const pending = daemon.handle({ t: "call", id: "s1", chat: "chatA", op: "status", args: { sessionId: "A", runId, wait_ms: 10_000 } });
		// The extension's frames keep arriving keyed by the id it said hello with.
		daemon.onExtFrame("A", { t: "session_changed", sessionId: "B", cwd: "/" });
		finish(daemon, "A", "the plan is done");
		const res = await pending;
		expect(res.data).toMatchObject({ sessionId: "B", runId, state: "completed", reply: "the plan is done", continuedIn: "B" });
		expect(readFileSync(layout.audit, "utf8")).toContain('"op":"session_continued","from":"A","to":"B"');
		expect(res.inbox.map((i) => i.text)).toContain("session A continued in B");
		await daemon.shutdown();
	});

	test("an extension reload in the same process (new id, same pid) rebinds the session and its chats", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000);
		const first = { send() {} };
		daemon.attachExt({ ...hello("A", "/"), pid: 333 }, first);
		await daemon.handle({ t: "call", id: "a", chat: "chatA", op: "sessions", args: { action: "attach", sessionId: "A" } });
		daemon.detachExt("A", first);

		expect(daemon.attachExt({ ...hello("B", "/"), pid: 333 }, { send() {} })).toEqual(["chatA"]);
		const res = await daemon.handle({ t: "call", id: "s", chat: "chatA", op: "status", args: { sessionId: "A" } });
		expect(res.data).toMatchObject({ sessionId: "B", continuedIn: "B" });
		expect(readFileSync(layout.audit, "utf8")).toContain('"rebound":true');
		await daemon.shutdown();
	});
});

describe("mode on attach", () => {
	test("a live session's first chat attach never changes its mode", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000);
		const sent: string[] = [];
		daemon.attachExt(hello("A", "/"), { send: (f: unknown) => void sent.push(JSON.stringify(f)) });
		await daemon.handle({ t: "call", id: "a", chat: "chatA", op: "sessions", args: { action: "attach", sessionId: "A" } });
		await daemon.handle({ t: "call", id: "b", chat: "chatB", op: "sessions", args: { action: "attach", sessionId: "A" } });
		expect(sent.some((f) => f.includes("x_mode_set"))).toBe(false);
		await daemon.shutdown();
	});
});

describe("update drain", () => {
	test("only a hello carrying the installed code drains; draining refuses spawns and exits when idle", async () => {
		const root = newRoot();
		const layout = paths(root);
		mkdirSync(layout.root, { recursive: true });
		const daemon = new Daemon(layout, 60_000, { loaded: "old", onDisk: () => "new" });

		// A foreign or stale extension copy (hash matches neither) is not an update.
		daemon.attachExt({ ...hello("s1", "/"), codeHash: "other" }, { send() {} });
		expect(daemon.draining).toBe(false);

		daemon.attachExt({ ...hello("s2", "/"), codeHash: "new" }, { send() {} });
		expect(daemon.draining).toBe(true);
		const open = await daemon.handle({ t: "call", id: "o", chat: "c", op: "sessions", args: { action: "open", cwd: root } });
		expect(open.error).toBe("daemon updating to new oh-my-claude code, retry in a moment");

		await daemon.done; // no spawned session is busy, so it exits on its own
		expect(JSON.parse(readFileSync(layout.restore, "utf8"))).toEqual([]);
		expect(readFileSync(layout.audit, "utf8")).toContain('"op":"drain_exit"');
	});
});
