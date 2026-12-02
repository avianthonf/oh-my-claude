import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CallFn } from "../../src/mcp/daemon-client.ts";
import { type RemoteConfig, defaultRemote } from "../../src/remote/config.ts";
import { createHandler } from "../../src/remote/http.ts";
import { MemoryStore } from "../../src/remote/store.ts";

const BASE = "https://omc.example.ts.net";
const okCall: CallFn = async (chat, op) => ({ ok: true, chat, data: { op }, inbox: [] });

type Audit = { kind: string; ip?: string };

let dir: string;
let sock: string;
let server: ReturnType<typeof Bun.serve>;
let events: Audit[];

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "omc-allow-"));
	sock = join(dir, "http.sock");
	events = [];
	const cfg: RemoteConfig = { ...defaultRemote(), allow: ["160.79.104.0/21"], allowMode: "enforce" };
	const handler = createHandler({
		store: new MemoryStore(),
		cfg: () => cfg,
		base: () => BASE,
		call: okCall,
		notify: () => {},
		audit: e => events.push(e as Audit),
	});
	server = Bun.serve({ unix: sock, fetch: req => handler(req) });
});

afterAll(() => {
	server.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

/** A request as the sidecar forwards it: funnel via header plus the peer IP in X-Forwarded-For. */
function sidecarRequest(ip: string): Promise<Response> {
	return fetch(`http://localhost/mcp`, {
		unix: sock,
		method: "POST",
		headers: { "x-omc-via": "funnel", "x-forwarded-for": ip, "content-type": "application/json" },
		body: "{}",
	} as RequestInit);
}

test("funnel: sidecar-supplied XFF inside the allowlist passes the IP check", async () => {
	const res = await sidecarRequest("160.79.104.10");
	expect(res.status).not.toBe(403); // no bearer: reaches auth, which returns 401
	expect(res.status).toBe(401);
	expect(events.some(e => e.kind === "ip_blocked")).toBe(false);
});

test("funnel: sidecar-supplied XFF outside the allowlist is blocked and audited with its IP", async () => {
	const res = await sidecarRequest("1.2.3.4");
	expect(res.status).toBe(403);
	const blocked = events.filter(e => e.kind === "ip_blocked");
	expect(blocked.map(e => e.ip)).toEqual(["1.2.3.4"]);
});
