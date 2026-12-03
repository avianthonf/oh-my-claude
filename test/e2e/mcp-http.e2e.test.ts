import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readRemote, sha256Hex, writeRemote } from "../../src/remote/config.ts";
import { type Envelope, type PendingUi, paths } from "../../src/protocol.ts";
import { cleanupTemp, installReaper, readIfExists, REPO, setupHome, teardown, tempDir, tmuxEnv } from "./helpers.ts";
import { MOCK_PROVIDER, startMock } from "./mock-model.ts";

installReaper();

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	await cleanupTemp();
});

const TOKEN = "e2e-tailnet-token";
const USER = "e2e@example.com";
/** The summary-size fix: one summarized event must stay small enough for a connector response. */
const EVENT_CAP = 4096;

/**
 * An MCP SDK client speaking streamable HTTP to the daemon's real `/mcp` handler on http.sock, as the
 * sidecar forwards a tailnet request (identity headers + tailnet bearer). Only the tsnet hop is skipped.
 */
async function mcpClient(home: string): Promise<{ call: (tool: string, args: Record<string, unknown>) => Promise<Envelope & { bytes: number }>; tools: () => Promise<string[]> }> {
	const cfg = readRemote(paths(home).state);
	writeRemote(paths(home).state, { ...cfg, tailnetUsers: [USER], tailnetBearerHash: sha256Hex(TOKEN) });
	const transport = new StreamableHTTPClientTransport(new URL("http://oh-my-claude/mcp"), {
		fetch: (url, init) => {
			const headers = new Headers(init?.headers);
			headers.set("authorization", `Bearer ${TOKEN}`);
			headers.set("x-omc-via", "tailnet");
			headers.set("x-omc-tailnet-user", USER);
			return fetch(url, { ...init, headers, unix: paths(home).http } as RequestInit);
		},
	});
	const client = new Client({ name: "e2e", version: "0.0.0" });
	await client.connect(transport);
	cleanups.push(() => client.close());
	return {
		call: async (tool, args) => {
			const r = await client.callTool({ name: tool, arguments: { chat: "chatA", ...args } }, undefined, { timeout: 120_000 });
			const first = Array.isArray(r.content) ? r.content[0] : undefined;
			const text = first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : "";
			return { ...(r.structuredContent as unknown as Envelope), bytes: Buffer.byteLength(text) };
		},
		tools: async () => (await client.listTools()).tools.map((t) => t.name),
	};
}

function ok<T>(env: Envelope): T {
	if (!env.ok) throw new Error(env.error ?? "op failed");
	return env.data as T;
}

interface EventsData {
	cursor: number;
	events: { seq: number; ev: { type: string; busy?: boolean; planContent?: unknown } }[];
	pendingUi: PendingUi[];
}

describe.skipIf(!process.env.OMC_E2E)("MCP client over the real HTTP /mcp", () => {
	test("spawned session: plan keep stays bound, busy turn reports isIdle false, small summaries, paging", async () => {
		const { home } = await setupHome();
		cleanups.push(() => teardown(home));
		const mcp = await mcpClient(home);
		expect((await mcp.tools()).sort()).toEqual(["agents", "answer", "close_session", "control", "events", "exec", "link", "message", "rpc_raw", "sessions", "status", "takeover"]);

		const cwd = tempDir("omc-cwd-");

		const sid = ok<{ sessionId: string }>(await mcp.call("sessions", { action: "open", cwd, plan: true })).sessionId;
		expect(ok<{ model?: { provider?: string } }>(await mcp.call("rpc_raw", { sessionId: sid, frame: { type: "get_state" } })).model?.provider).toBe(MOCK_PROVIDER);
		// Scripted plan turn; the first reply is delayed so the turn is observably busy.
		startMock().queue(
			{ delayMs: 4000, reply: { tool: "write", args: { path: "local://hello-plan.md", content: "1. write hello.txt containing hi" } } },
			{ tool: "bash", args: { command: "propose hello" } },
			"kept the plan",
		);
		// message blocks until the run leaves running (here: the plan review makes it waiting); watch events meanwhile.
		const sent = mcp.call("message", { sessionId: sid, text: "Plan how to create hello.txt containing hi. Keep the plan short.", mode: "prompt" });

		// Events with the tracked cursor (no cursor passed), until the plan review arrives.
		let sawBusy = false;
		let idleDuringTurn: unknown;
		let review: PendingUi | undefined;
		const deadline = Date.now() + 600_000;
		while (!review) {
			if (Date.now() > deadline) throw new Error("no plan review");
			const d = ok<EventsData>(await mcp.call("events", { sessionId: sid, wait_ms: 20_000 }));
			for (const e of d.events) {
				expect(Buffer.byteLength(JSON.stringify(e))).toBeLessThan(EVENT_CAP);
				expect(e.ev.planContent).toBeUndefined();
				if (e.ev.type === "busy" && e.ev.busy === true && !sawBusy) {
					sawBusy = true;
					idleDuringTurn = ok<{ isIdle?: boolean }>(await mcp.call("rpc_raw", { sessionId: sid, frame: { type: "get_state" } })).isIdle;
				}
			}
			review = d.pendingUi.find((p) => p.kind === "plan_review");
		}
		expect(sawBusy).toBe(true);
		expect(idleDuringTurn).toBe(false);
		const answered = ok<{ state: string; howToAnswer?: string[] }>(await sent);
		expect(answered.state).toBe("waiting");
		expect(answered.howToAnswer?.[0]).toContain("approve:true");

		// keep: resolve natively; the session's extension stays bound (no rebinding hello).
		ok(await mcp.call("answer", { sessionId: sid, requestId: review.requestId, value: { choice: "keep" } }));
		await Bun.sleep(5000);
		const list = ok<{ sessions: { sessionId: string; kind: string; capabilities?: { planReview?: string } }[] }>(
			await mcp.call("sessions", { action: "list" }),
		);
		const me = list.sessions.find((s) => s.sessionId === sid);
		expect(me?.kind).toBe("spawned");
		expect(me?.capabilities?.planReview).toBe("native");
		const hellos = (readIfExists(paths(home).audit) ?? "").split("\n").filter((l) => l.includes('"ext_hello"') && l.includes(sid));
		expect(hellos.length).toBe(1);

		// Paging over the stored sessions: two stored (not live) sessions in the isolated agent dir.
		const seedDir = join(String(process.env.PI_CODING_AGENT_DIR), "sessions", "-e2e-seed");
		mkdirSync(seedDir, { recursive: true });
		for (const id of ["seed-1", "seed-2"]) {
			writeFileSync(join(seedDir, `${id}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd })}\n`);
		}
		// Page 2 starts after page 1 and does not repeat it.
		const p1 = ok<{ sessions: { sessionId: string; kind: string }[]; nextCursor?: number }>(await mcp.call("sessions", { action: "list", limit: 1 }));
		expect(p1.nextCursor).toBeDefined();
		const p2 = ok<{ sessions: { sessionId: string; kind: string }[] }>(await mcp.call("sessions", { action: "list", limit: 1, cursor: p1.nextCursor }));
		const stored = (p: { sessions: { sessionId: string; kind: string }[] }) => p.sessions.filter((s) => s.kind === "stored").map((s) => s.sessionId);
		expect(stored(p1)).toHaveLength(1);
		expect(stored(p2)).toHaveLength(1);
		expect(stored(p2)[0]).not.toBe(stored(p1)[0]);
	}, 900_000);

	test("live tmux session: link, and a slash command typed over a real ghost suggestion", async () => {
		const { home } = await setupHome();
		const tmuxName = `omc-e2e-http-${process.pid}`;
		cleanups.push(() => teardown(home, tmuxName));
		const mcp = await mcpClient(home);
		// Main turn: a substantive answer; side requests (omp's next-prompt prediction) get a suggestion to paint.
		startMock().queue("add() subtracts instead of adding: it returns a - b where it should return a + b.");
		startMock().respond((req) => (req.side ? (req.lastUser.trimStart().startsWith("<title-request>") ? "Calc bug" : "Fix the bug in add") : "ok"));
		const cwd = tempDir("omc-live-");
		const overlay = join(cwd, "collab.yml");
		// A turn with an obvious next step: the predictor skips trivial exchanges ("Reply with exactly: ok").
		writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
		writeFileSync(overlay, "collab:\n  autoStart: view\n");
		execFileSync("tmux", [
			"-L", tmuxName, "new-session", "-d", "-s", "live", "-x", "200", "-y", "50",
			`cd ${cwd} && ${tmuxEnv({ OMC_HOME: home })} omp --config=${overlay} -e ${join(REPO, "src", "extension", "index.ts")}`,
		]);
		let sid: string | undefined;
		for (const end = Date.now() + 120_000; !sid && Date.now() < end; await Bun.sleep(2000)) {
			const l = ok<{ sessions: { sessionId: string; kind: string; sessionFile?: string }[] }>(await mcp.call("sessions", { action: "list" }));
			sid = l.sessions.find((s) => s.kind === "live" && s.sessionFile)?.sessionId;
		}
		if (!sid) throw new Error("live session never connected");
		expect(ok<{ model?: { provider?: string } }>(await mcp.call("rpc_raw", { sessionId: sid, frame: { type: "get_state" } })).model?.provider).toBe(MOCK_PROVIDER);

		const link = await mcp.call("link", { sessionId: sid, access: "view" });
		expect(link.ok, link.error).toBe(true);

		// A finished turn leaves omp's suggested next prompt as ghost text in the composer.
		ok(await mcp.call("control", { sessionId: sid, action: "mode", mode: "plan", modeAction: "exit" }));
		ok(await mcp.call("message", { sessionId: sid, text: "Read calc.py and tell me in one sentence what bug it has. Do not fix it yet.", mode: "prompt" }));
		let cursor = 0;
		for (let busySeen = false, idle = false; !idle; ) {
			const d = ok<EventsData>(await mcp.call("events", { sessionId: sid, cursor, wait_ms: 20_000 }));
			cursor = d.cursor;
			for (const e of d.events) {
				if (e.ev.type === "busy" && e.ev.busy) busySeen = true;
				if (e.ev.type === "busy" && !e.ev.busy && busySeen) idle = true;
			}
		}
		// composer.predictions (default on; one ephemeral call to the session's model, which may answer "skip")
		// paints the predicted next message as dim ghost text on the empty composer's bottom row, after `╰─`.
		const composerText = (screen: string): string => {
			const row = screen.trimEnd().split("\n").findLast((r) => r.trimStart().startsWith("╰─")) ?? "";
			return row.trimStart().slice("╰─".length).replace(/⇧⇥ to change thinking effort/, "").trim();
		};
		let ghost = "";
		for (const end = Date.now() + 90_000; !ghost && Date.now() < end; await Bun.sleep(1000)) {
			ghost = composerText(ok<string>(await mcp.call("control", { sessionId: sid, action: "screen" })));
		}
		console.log("ghost suggestion:", JSON.stringify(ghost));
		expect(ghost).not.toBe("");

		const cmd = ok<{ routed: string }>(await mcp.call("control", { sessionId: sid, action: "command", text: "/plan" }));
		expect(cmd.routed).toBe("multiplexer");
		let toggled = false;
		for (const end = Date.now() + 30_000; !toggled && Date.now() < end; ) {
			const d = ok<EventsData>(await mcp.call("events", { sessionId: sid, cursor, wait_ms: 10_000 }));
			cursor = d.cursor;
			toggled = d.events.some((e) => e.ev.type === "mode_changed");
		}
		expect(toggled).toBe(true);
		startMock().reset();
	}, 900_000);
});
