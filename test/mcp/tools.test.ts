import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DaemonClient } from "../../src/mcp/daemon-client.ts";
import { registerTools } from "../../src/mcp/tools.ts";
import { LineDecoder, encode, paths } from "../../src/protocol.ts";

interface Frame {
	t: string;
	token?: string;
	id?: string;
	chat?: string;
	op?: string;
	args?: Record<string, unknown>;
}

const TOKEN = "test-token";
const SESSIONS = [{ sessionId: "abc123" }, { sessionId: "abd999" }, { sessionId: "xyz000" }];
let root: string;
let daemon: Server;
/** Every `call` frame the fake daemon received, in order. */
let received: Frame[] = [];

/** Fake daemon: `sessions list` returns SESSIONS, `events` returns a cursor of 7, anything else echoes its args. */
function respond(frame: Frame): unknown {
	if (frame.op === "sessions" && frame.args?.action === "list") return { sessions: SESSIONS };
	if (frame.op === "events") return { sessionId: frame.args?.sessionId, cursor: 7, events: [], pendingUi: [] };
	return { op: frame.op, args: frame.args };
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "omc-"));
	writeFileSync(paths(root).secrets, JSON.stringify({ token: TOKEN }));
	daemon = createServer(sock => {
		const decoder = new LineDecoder();
		let authed = false;
		sock.on("data", chunk => {
			for (const frame of decoder.push(chunk.toString("utf8")) as Frame[]) {
				if (frame.t === "client") {
					authed = frame.token === TOKEN;
					continue;
				}
				if (!authed || frame.t !== "call") {
					sock.end();
					return;
				}
				received.push(frame);
				const envelope = { ok: true, chat: frame.chat, data: respond(frame), inbox: [] };
				sock.write(encode({ t: "result", id: frame.id, envelope }));
			}
		});
	});
	await new Promise<void>(resolve => daemon.listen(paths(root).socket, resolve));
});

afterAll(() => {
	daemon.close();
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	received = [];
});

async function connect(): Promise<Client> {
	const server = new McpServer({ name: "oh-my-claude-test", version: "0.0.0" });
	registerTools(server, new DaemonClient(root).call);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "test", version: "0.0.0" });
	await client.connect(clientTransport);
	return client;
}

test("tools/list returns the twelve tools and one call round-trips through the daemon", async () => {
	const client = await connect();

	const { tools } = await client.listTools();
	expect(tools.map(tool => tool.name).sort()).toEqual(
		["agents", "answer", "close_session", "control", "events", "exec", "link", "message", "rpc_raw", "sessions", "status", "takeover"].sort(),
	);

	const result = await client.callTool({ name: "sessions", arguments: { chat: "c1", action: "rename", name: "x" } });
	const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
	const envelope = JSON.parse(text.split("\n")[1] ?? "");
	expect(envelope.ok).toBe(true);
	expect(envelope.chat).toBe("c1");
	expect(envelope.data).toEqual({ op: "sessions", args: { action: "rename", name: "x" } });
	expect(result.structuredContent).toEqual(envelope);
	expect(result.isError).toBeFalsy();

	await client.close();
});

test("close_session reaches the daemon as sessions with action close", async () => {
	const client = await connect();

	await client.callTool({ name: "close_session", arguments: { chat: "c1", sessionId: "xyz000" } });
	expect(received.map(frame => frame.op)).toEqual(["sessions", "sessions"]);
	expect(received.at(-1)?.args).toEqual({ action: "close", sessionId: "xyz000" });

	await client.close();
});

test("tool results carry structuredContent and every tool has annotations", async () => {
	const client = await connect();

	const { tools } = await client.listTools();
	for (const tool of tools) {
		expect(tool.annotations?.title).toBeTruthy();
		expect(tool.annotations?.readOnlyHint).toBeDefined();
		expect(tool.annotations?.destructiveHint).toBeDefined();
		expect(tool.annotations?.idempotentHint).toBeDefined();
		expect(tool.annotations?.openWorldHint).toBe(false);
	}
	const readOnly = tools.filter(tool => tool.annotations?.readOnlyHint).map(tool => tool.name).sort();
	expect(readOnly).toEqual(["status"]);

	const result = await client.callTool({ name: "events", arguments: { chat: "c1", sessionId: "abc123" } });
	expect(result.structuredContent).toMatchObject({ ok: true, chat: "c1" });
	const summary = (result.content as Array<{ text: string }>)[0]?.text.split("\n")[0];
	expect(summary).toBe("events: ok");

	await client.close();
});

test("events without cursor reuses the tracked cursor per (chat, sessionId)", async () => {
	const client = await connect();

	await client.callTool({ name: "events", arguments: { chat: "c1", sessionId: "abc123" } });
	expect(received.at(-1)?.args?.cursor).toBeUndefined();

	await client.callTool({ name: "events", arguments: { chat: "c1", sessionId: "abc123" } });
	expect(received.at(-1)?.args?.cursor).toBe(7);

	// A different chat has its own cursor.
	await client.callTool({ name: "events", arguments: { chat: "c2", sessionId: "abc123" } });
	expect(received.at(-1)?.args?.cursor).toBeUndefined();

	await client.close();
});

test("a unique sessionId prefix resolves via sessions list before the call", async () => {
	const client = await connect();

	const result = await client.callTool({ name: "events", arguments: { chat: "c1", sessionId: "xyz" } });
	expect(received.map(frame => frame.op)).toEqual(["sessions", "events"]);
	expect(received.at(-1)?.args?.sessionId).toBe("xyz000");
	expect(result.isError).toBeFalsy();

	await client.close();
});

test("an ambiguous sessionId prefix errors, lists candidates, and sends no call", async () => {
	const client = await connect();

	const result = await client.callTool({ name: "events", arguments: { chat: "c1", sessionId: "ab" } });
	expect(result.isError).toBe(true);
	expect(result.structuredContent).toMatchObject({ ok: false });
	const content: unknown = result.structuredContent;
	const error = content && typeof content === "object" && "error" in content && typeof content.error === "string" ? content.error : "";
	expect(error).toContain("abc123");
	expect(error).toContain("abd999");
	expect(received.map(frame => frame.op)).toEqual(["sessions"]);

	await client.close();
});

test("an exact sessionId wins over prefix matching", async () => {
	const client = await connect();

	await client.callTool({ name: "status", arguments: { chat: "c1", sessionId: "abc123" } });
	expect(received.map(frame => frame.op)).toEqual(["sessions", "status"]);
	expect(received.at(-1)?.args?.sessionId).toBe("abc123");

	await client.close();
});
