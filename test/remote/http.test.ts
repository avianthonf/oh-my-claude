import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallFn } from "../../src/mcp/daemon-client.ts";
import { type RemoteConfig, defaultRemote, sha256Hex } from "../../src/remote/config.ts";
import { createHandler, scopedCall } from "../../src/remote/http.ts";
import { authorizeGet, authorizePost, register, resourceUrl } from "../../src/remote/oauth.ts";
import { type Scope } from "../../src/remote/scopes.ts";
import { createPairing } from "../../src/remote/pairing.ts";
import { emptyOAuthState, MemoryStore } from "../../src/remote/store.ts";
import { Daemon } from "../../src/daemon/state.ts";
import { paths } from "../../src/protocol.ts";

const BASE = "https://omc.example.ts.net";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const FUNNEL_IP = "160.79.104.5"; // inside DEFAULT_ALLOW
const okCall: CallFn = async (chat, op) => ({ ok: true, chat, data: { op }, inbox: [] });

function cfgWith(patch: Partial<RemoteConfig> = {}): RemoteConfig {
	return { ...defaultRemote(), ...patch };
}

/** Plants a live access token directly in the store; returns the plaintext. */
function plantAccess(store: MemoryStore, scopes: Scope[], audience = resourceUrl(BASE), now = Date.now()): string {
	const tok = `omc_at_${randomUUID()}`;
	const state = emptyOAuthState();
	const familyId = randomUUID();
	state.families[familyId] = { clientId: "c", revoked: false };
	state.access[sha256Hex(tok)] = { familyId, clientId: "c", scopes, audience, expiresAt: now + 60_000 };
	store.write(state);
	return tok;
}

function funnelHeaders(extra: Record<string, string> = {}): Record<string, string> {
	return { "x-omc-via": "funnel", "x-forwarded-for": FUNNEL_IP, ...extra };
}

let dir: string;
let sock: string;
let server: ReturnType<typeof Bun.serve>;
let store: MemoryStore;
let tailnetCfg: RemoteConfig;
const TAILNET_TOKEN = "tailnet-secret";

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "omc-http-"));
	sock = join(dir, "http.sock");
	store = new MemoryStore();
	tailnetCfg = cfgWith({ tailnetUsers: ["alice@example.com"], tailnetTags: ["tag:ops"], tailnetBearerHash: sha256Hex(TAILNET_TOKEN) });
	const handler = createHandler({
		store,
		cfg: () => tailnetCfg,
		base: () => BASE,
		call: okCall,
		notify: () => {},
		audit: () => {},
	});
	server = Bun.serve({ unix: sock, fetch: req => handler(req) });
});

afterAll(() => {
	server.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

function unixFetch(url: string, init: RequestInit = {}): Promise<Response> {
	return fetch(url, { ...init, unix: sock } as RequestInit);
}

test("missing X-Omc-Via is rejected", async () => {
	const res = await unixFetch(`http://localhost/mcp`, { method: "POST", headers: { "x-forwarded-for": FUNNEL_IP } });
	expect(res.status).toBe(403);
});

test("read-scope token: exec and rpc_raw are refused as insufficient_scope", async () => {
	const readOnly = scopedCall(okCall, ["omc:read"]);
	const exec = await readOnly("chat", "exec", {});
	const raw = await readOnly("chat", "rpc_raw", {});
	for (const env of [exec, raw]) {
		expect(env.ok).toBe(false);
		expect(env.error).toContain("insufficient_scope");
	}
	const read = await readOnly("chat", "events", {});
	expect(read.ok).toBe(true);
});

test("funnel /mcp: a valid token drives a real MCP initialize + tools/list over the unix socket", async () => {
	const tok = plantAccess(store, ["omc:read", "omc:control", "omc:exec"]);
	const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
		requestInit: { headers: funnelHeaders({ authorization: `Bearer ${tok}` }) },
		fetch: (input, init) => unixFetch(String(input), init),
	});
	const client = new Client({ name: "test", version: "0.0.0" });
	await client.connect(transport);
	const { tools } = await client.listTools();
	expect(tools.length).toBeGreaterThan(0);
	await client.close();
});

test("funnel /mcp: no bearer returns 401 with resource_metadata", async () => {
	const res = await unixFetch(`http://localhost/mcp`, { method: "POST", headers: funnelHeaders() });
	expect(res.status).toBe(401);
	expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
});

test("tailnet: correct user and bearer is served", async () => {
	const res = await unixFetch(`http://localhost/mcp`, {
		method: "POST",
		headers: {
			"x-omc-via": "tailnet",
			"x-omc-tailnet-user": "alice@example.com",
			authorization: `Bearer ${TAILNET_TOKEN}`,
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
	});
	expect(res.status).toBe(200);
});

test("tailnet /mcp calls are audited with via tailnet and the tailnet user", async () => {
	const root = mkdtempSync(join(tmpdir(), "omc-audit-"));
	const layout = paths(root);
	mkdirSync(layout.root, { recursive: true });
	const daemon = new Daemon(layout, 60_000);
	try {
		const handler = createHandler({
			store,
			cfg: () => tailnetCfg,
			base: () => BASE,
			call: (chat, op, args, origin) => daemon.handle({ t: "call", id: randomUUID(), chat, op, args, origin }),
			notify: () => {},
			audit: () => {},
		});
		const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
			requestInit: { headers: { "x-omc-via": "tailnet", "x-omc-tailnet-user": "alice@example.com", authorization: `Bearer ${TAILNET_TOKEN}` } },
			fetch: (input, init) => handler(new Request(String(input), init)),
		});
		const client = new Client({ name: "test", version: "0.0.0" });
		await client.connect(transport);
		await client.callTool({ name: "sessions", arguments: { chat: "remote-chat", action: "list" } });
		await client.close();
		const lines = readFileSync(layout.audit, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
		expect(lines.find(l => l.chat === "remote-chat" && l.op === "sessions")).toMatchObject({ via: "tailnet", user: "alice@example.com" });
	} finally {
		await daemon.shutdown();
		rmSync(root, { recursive: true, force: true });
	}
});

test("disabledTools hides extra tools from /mcp and leaves default tools", async () => {
	const saved = tailnetCfg;
	tailnetCfg = { ...saved, disabledTools: ["exec", "message"] };
	try {
		const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
			requestInit: { headers: { "x-omc-via": "tailnet", "x-omc-tailnet-user": "alice@example.com", authorization: `Bearer ${TAILNET_TOKEN}` } },
			fetch: (input, init) => unixFetch(String(input), init),
		});
		const client = new Client({ name: "test", version: "0.0.0" });
		await client.connect(transport);
		const names = (await client.listTools()).tools.map(tool => tool.name);
		expect(names).not.toContain("exec");
		expect(names).toContain("message");
		await client.close();
	} finally {
		tailnetCfg = saved;
	}
});

test("tailnet: wrong user is rejected even with a valid bearer", async () => {
	const res = await unixFetch(`http://localhost/mcp`, {
		method: "POST",
		headers: { "x-omc-via": "tailnet", "x-omc-tailnet-user": "mallory@example.com", authorization: `Bearer ${TAILNET_TOKEN}` },
	});
	expect(res.status).toBe(401);
});

test("tailnet: matching tag grants access; bad bearer is rejected", async () => {
	const tagged = await unixFetch(`http://localhost/mcp`, {
		method: "POST",
		headers: { "x-omc-via": "tailnet", "x-omc-tailnet-tags": "tag:ops", authorization: `Bearer ${TAILNET_TOKEN}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
	});
	expect(tagged.status).toBe(200);
	const badBearer = await unixFetch(`http://localhost/mcp`, {
		method: "POST",
		headers: { "x-omc-via": "tailnet", "x-omc-tailnet-user": "alice@example.com", authorization: "Bearer nope" },
	});
	expect(badBearer.status).toBe(401);
});

test("consent page defaults to all three scopes", async () => {
	const c = { store, now: () => Date.now(), base: BASE, redirectAllowlist: [REDIRECT], notify: () => {}, audit: () => {} };
	const reg = await register(
		new Request(`${BASE}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) }),
		c,
	);
	const { client_id } = (await reg.json()) as { client_id: string };
	const url = new URL(`${BASE}/authorize`);
	url.search = new URLSearchParams({
		client_id,
		redirect_uri: REDIRECT,
		response_type: "code",
		code_challenge: createHash("sha256").update("v").digest("base64url"),
		code_challenge_method: "S256",
		resource: resourceUrl(BASE),
	}).toString();
	const html = await authorizeGet(url, c).text();
	for (const s of ["omc:read", "omc:control", "omc:exec"]) expect(html).toContain(`value="${s}"`);
});

test("successful authorization triggers the connector notice", async () => {
	const notices: string[] = [];
	const c = { store, now: () => Date.now(), base: BASE, redirectAllowlist: [REDIRECT], notify: (t: string) => notices.push(t), audit: () => {} };
	const reg = await register(
		new Request(`${BASE}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "claude", redirect_uris: [REDIRECT] }) }),
		c,
	);
	const { client_id } = (await reg.json()) as { client_id: string };
	const { code } = createPairing(store, Date.now());
	const res = await authorizePost(
		new Request(`${BASE}/authorize`, {
			method: "POST",
			body: new URLSearchParams({
				client_id,
				redirect_uri: REDIRECT,
				response_type: "code",
				code_challenge: createHash("sha256").update("v").digest("base64url"),
				code_challenge_method: "S256",
				resource: resourceUrl(BASE),
				requested_scope: "omc:read",
				scope: "omc:read",
				pairing: code,
			}),
		}),
		c,
	);
	expect(res.status).toBe(302);
	expect(notices).toContain("Claude connector authorized: claude");
});
