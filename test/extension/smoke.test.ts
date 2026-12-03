import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineDecoder, encode, type ExtToDaemon } from "../../src/protocol.ts";
import { executeCommand } from "../../src/extension/commands.ts";
import ohMyClaudeExtension, { EXTENSION_LOADED } from "../../src/extension/index.ts";

/** Each test simulates a fresh omp process; clear the per-process load guard. */
const freshLoad = (pi: OmpPi): void => {
	delete (globalThis as Record<symbol, unknown>)[EXTENSION_LOADED];
	ohMyClaudeExtension(pi);
};
import type { OmpCtx, OmpPi } from "../../src/extension/omp-types.ts";

let dir: string;
let server: ReturnType<typeof Bun.listen> | undefined;
const frames: ExtToDaemon[] = [];
const decoders = new WeakMap<object, LineDecoder>();
let clientSocket: { write(data: string): number } | undefined;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "omc-ext-"));
	process.env.OMC_HOME = dir;
	server = Bun.listen({
		unix: join(dir, "daemon.sock"),
		socket: {
			open(socket) {
				clientSocket = socket;
				decoders.set(socket, new LineDecoder());
			},
			data(socket, data) {
				const decoder = decoders.get(socket);
				if (!decoder) return;
				for (const f of decoder.push(Buffer.from(data).toString("utf8"))) frames.push(f as ExtToDaemon);
			},
		},
	});
});

afterAll(() => {
	server?.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

test("hello round-trip and steer command", async () => {
	const handlers = new Map<string, (event: unknown, ctx: OmpCtx) => unknown>();
	const sent: Array<[string, unknown]> = [];
	const pi: OmpPi = {
		on(name, handler) {
			handlers.set(name, handler);
		},
		sendUserMessage(text, options) {
			sent.push([text, options]);
		},
		registerTool() {},
	};
	const ctx = {
		cwd: dir,
		mode: "rpc",
		agent: { kind: "main" },
		ui: { setEditorText() {}, notify() {} },
		sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => undefined },
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
		shutdown() {},
		compact() {},
		resolvePlanReview: () => false,
	} as unknown as OmpCtx;

	freshLoad(pi);
	// A second copy in the same process (daemon `-e` plus the installed plugin) must register nothing.
	const before = handlers.size;
	const extra = { ...pi, on: () => {
		throw new Error("second load registered a handler");
	} } as unknown as OmpPi;
	ohMyClaudeExtension(extra);
	expect(handlers.size).toBe(before);
	await handlers.get("session_start")?.({}, ctx);

	const waitFor = async (pred: () => boolean): Promise<void> => {
		for (let i = 0; i < 100 && !pred(); i++) await Bun.sleep(20);
		expect(pred()).toBe(true);
	};
	await waitFor(() => frames.some((f) => f.t === "hello"));
	const hello = frames.find((f) => f.t === "hello");
	expect(hello).toMatchObject({ t: "hello", sessionId: "sess-1", cwd: dir, proto: 1 });

	clientSocket?.write(encode({ t: "cmd", id: "c1", cmd: { type: "steer", message: "hi" } }));
	await waitFor(() => frames.some((f) => f.t === "res" && f.id === "c1"));
	expect(sent).toEqual([["hi", { deliverAs: "steer" }]]);
	expect(frames.find((f) => f.t === "res" && f.id === "c1")).toMatchObject({ success: true });

	clientSocket?.write(encode({ t: "cmd", id: "c2", cmd: { type: "get_subagents" } }));
	await waitFor(() => frames.some((f) => f.t === "res" && f.id === "c2"));
	expect(frames.find((f) => f.t === "res" && f.id === "c2")).toMatchObject({ success: false, unsupported: true });

	await handlers.get("session_shutdown")?.({}, ctx);
});

test("plan_review_requested normalizes options to choices and planFilePath to planPath", async () => {
	const handlers = new Map<string, (event: unknown, ctx: OmpCtx) => unknown>();
	const pi: OmpPi = {
		on(name, handler) {
			handlers.set(name, handler);
		},
		sendUserMessage() {},
		registerTool() {},
	};
	const ctx = {
		cwd: dir,
		mode: "rpc",
		agent: { kind: "main" },
		ui: { setEditorText() {}, notify() {} },
		sessionManager: { getSessionId: () => "sess-plan" },
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
		shutdown() {},
		resolvePlanReview: () => false,
	} as unknown as OmpCtx;
	freshLoad(pi);
	await handlers.get("session_start")?.({}, ctx);
	const before = frames.length;
	for (let i = 0; i < 100 && !frames.slice(before).some((f) => f.t === "hello"); i++) await Bun.sleep(20);
	await handlers.get("plan_review_requested")?.(
		{
			type: "plan_review_requested",
			reviewId: "r1",
			sessionId: "sess-plan",
			title: "T",
			planFilePath: "/tmp/plan.md",
			planContent: "x",
			options: [
				{ id: "execute", label: "Approve and execute" },
				{ id: "refine", label: "Refine plan", disabled: true },
			],
		},
		ctx,
	);
	// Real unix-socket I/O: the frame arrives asynchronously, so poll for it rather than guess a delay.
	let evt: ExtToDaemon | undefined;
	for (let i = 0; i < 100 && !evt; i++) {
		await Bun.sleep(20);
		evt = frames.slice(before).find((f) => f.t === "evt");
	}
	expect(evt).toMatchObject({ ev: { type: "plan_review_requested", reviewId: "r1", planPath: "/tmp/plan.md", choices: [{ id: "execute", label: "Approve and execute" }, { id: "refine", label: "Refine plan", disabled: true }] } });
	// Close the link, or it redials after the fake daemon stops and autostarts a real daemon in `dir`.
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("get_state reports isIdle from the tracked agent busy state, not ctx.isIdle()", async () => {
	const pi = { sendUserMessage() {}, registerTool() {}, on() {} } as unknown as OmpPi;
	const ctx = {
		cwd: dir,
		mode: "rpc",
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => "sess-busy", getSessionFile: () => undefined },
	} as unknown as OmpCtx;
	let busy = true;
	const busyState = await executeCommand({ type: "get_state" } as never, pi, ctx, () => busy);
	expect(busyState).toMatchObject({ success: true, data: { isIdle: false } });
	busy = false;
	const idleState = await executeCommand({ type: "get_state" } as never, pi, ctx, () => busy);
	expect(idleState).toMatchObject({ success: true, data: { isIdle: true } });
});
