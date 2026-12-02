import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MemoryStore } from "../../src/remote/store.ts";
import {
	type OAuthContext,
	authorizeGet,
	authorizePost,
	register,
	resourceUrl,
	token,
	verifyAccess,
} from "../../src/remote/oauth.ts";
import { createPairing } from "../../src/remote/pairing.ts";
import { AlertLimiter, ipAllowed, ipInCidr } from "../../src/remote/allowlist.ts";

const BASE = "https://omc.example.ts.net";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function ctx(store: MemoryStore, clock: { t: number }): OAuthContext {
	return {
		store,
		now: () => clock.t,
		base: BASE,
		redirectAllowlist: [REDIRECT],
		notify: () => {},
		audit: () => {},
	};
}

const challenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function form(fields: Record<string, string | string[]>): Request {
	const f = new URLSearchParams();
	for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
	return new Request(`${BASE}/`, { method: "POST", body: f });
}

async function registerClient(c: OAuthContext, redirect = REDIRECT): Promise<string> {
	const res = await register(
		new Request(`${BASE}/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "claude", redirect_uris: [redirect] }),
		}),
		c,
	);
	expect(res.status).toBe(201);
	const body = (await res.json()) as { client_id: string };
	return body.client_id;
}

/** Runs authorize + code exchange and returns the issued token set. */
async function issueTokens(c: OAuthContext, clientId: string, verifier = "v".repeat(64)) {
	const { code } = await authorize(c, clientId, verifier);
	const res = await token(
		form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }),
		c,
	);
	expect(res.status).toBe(200);
	return (await res.json()) as { access_token: string; refresh_token: string };
}

async function authorize(c: OAuthContext, clientId: string, verifier: string, pairing?: string) {
	const code = pairing ?? createPairing(c.store, c.now()).code;
	const res = await authorizePost(
		form({
			client_id: clientId,
			response_type: "code",
			code_challenge_method: "S256",
			redirect_uri: REDIRECT,
			code_challenge: challenge(verifier),
			state: "s",
			resource: resourceUrl(BASE),
			requested_scope: "omc:read omc:exec",
			scope: ["omc:read", "omc:exec"],
			pairing: code,
		}),
		c,
	);
	expect(res.status).toBe(302);
	const location = new URL(res.headers.get("location") ?? "");
	return { code: location.searchParams.get("code") ?? "" };
}

test("PKCE: missing or wrong verifier is rejected, code is single-use", async () => {
	const store = new MemoryStore();
	const clock = { t: 1_000_000 };
	const c = ctx(store, clock);
	const clientId = await registerClient(c);
	const { code } = await authorize(c, clientId, "right".repeat(16));

	const wrong = await token(
		form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: "wrong" }),
		c,
	);
	expect(wrong.status).toBe(400);
	// The failed exchange still consumes the code.
	const reuse = await token(
		form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: "right".repeat(16) }),
		c,
	);
	expect(reuse.status).toBe(400);
});

test("DCR: redirect URIs outside the allowlist are refused", async () => {
	const c = ctx(new MemoryStore(), { t: 1 });
	const res = await register(
		new Request(`${BASE}/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }),
		}),
		c,
	);
	expect(res.status).toBe(400);
});

test("refresh rotation: reuse of a rotated refresh token revokes the family", async () => {
	const store = new MemoryStore();
	const clock = { t: 1_000_000 };
	const c = ctx(store, clock);
	const clientId = await registerClient(c);
	const first = await issueTokens(c, clientId);

	const rotate = (rt: string) =>
		token(form({ grant_type: "refresh_token", refresh_token: rt, client_id: clientId }), c);
	const second = await rotate(first.refresh_token);
	expect(second.status).toBe(200);
	const next = (await second.json()) as { refresh_token: string; access_token: string };

	// Reusing the rotated token burns the whole family, including the newest token.
	const reuse = await rotate(first.refresh_token);
	expect(reuse.status).toBe(400);
	const afterReuse = await rotate(next.refresh_token);
	expect(afterReuse.status).toBe(400);
	expect(verifyAccess(store, next.access_token, resourceUrl(BASE), clock.t)).toBeNull();
});

test("refresh tokens expire after 90 days unused", async () => {
	const store = new MemoryStore();
	const clock = { t: 1_000_000 };
	const c = ctx(store, clock);
	const clientId = await registerClient(c);
	const tokens = await issueTokens(c, clientId);

	clock.t += 90 * 24 * 60 * 60 * 1000 + 1;
	const res = await token(
		form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }),
		c,
	);
	expect(res.status).toBe(400);
});

test("audience mismatch: access token for another resource is rejected", async () => {
	const store = new MemoryStore();
	const clock = { t: 1_000_000 };
	const c = ctx(store, clock);
	const clientId = await registerClient(c);
	const tokens = await issueTokens(c, clientId);

	expect(verifyAccess(store, tokens.access_token, resourceUrl(BASE), clock.t)).not.toBeNull();
	expect(verifyAccess(store, tokens.access_token, "https://other.example/mcp", clock.t)).toBeNull();
});

test("pairing: five failed attempts lock out further attempts", async () => {
	const store = new MemoryStore();
	const clock = { t: 1_000_000 };
	const c = ctx(store, clock);
	const clientId = await registerClient(c);
	createPairing(store, clock.t);

	for (let i = 0; i < 4; i++) {
		const res = await authorizePost(
			form({
				client_id: clientId,
				response_type: "code",
				code_challenge_method: "S256",
				redirect_uri: REDIRECT,
				code_challenge: challenge("v".repeat(64)),
				resource: resourceUrl(BASE),
				requested_scope: "omc:read",
				scope: ["omc:read"],
				pairing: "WRONG-CODE",
			}),
			c,
		);
		expect(res.status).toBe(400);
	}
	const locked = await authorizePost(
		form({
			client_id: clientId,
			response_type: "code",
			code_challenge_method: "S256",
			redirect_uri: REDIRECT,
			code_challenge: challenge("v".repeat(64)),
			resource: resourceUrl(BASE),
			requested_scope: "omc:read",
			scope: ["omc:read"],
			pairing: "WRONG-CODE",
		}),
		c,
	);
	expect(locked.status).toBe(429);
});

test("XFF allowlist: single IP checked against CIDR list", () => {
	expect(ipInCidr("100.64.1.2", "100.64.0.0/10")).toBe(true);
	expect(ipInCidr("8.8.8.8", "100.64.0.0/10")).toBe(false);
	expect(ipAllowed("100.64.1.2", ["100.64.0.0/10"])).toBe(true);
	expect(ipAllowed("8.8.8.8", ["100.64.0.0/10"])).toBe(false);
});

test("valid-token blocked alert fires at most once per hour per key", () => {
	const limiter = new AlertLimiter();
	const t0 = 1_000_000;
	expect(limiter.allow("tok", t0)).toBe(true);
	expect(limiter.allow("tok", t0 + 60_000)).toBe(false);
	expect(limiter.allow("tok", t0 + 60 * 60 * 1000 + 1)).toBe(true);
});

/** Extracts <input> elements as attribute maps from the consent page HTML. */
function formInputs(html: string): Map<string, string>[] {
	return [...html.matchAll(/<input\b([^>]*)>/g)].map(m => {
		const attrs = new Map<string, string>();
		for (const a of m[1]!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs.set(a[1]!, a[2] ?? "");
		return attrs;
	});
}

test("consent round trip: rendered form posts back to a code that exchanges for tokens", async () => {
	const store = new MemoryStore();
	const clock = { t: 1_000 };
	const c = ctx(store, clock);
	const clientId = await registerClient(c);
	const verifier = "r".repeat(64);
	const url = new URL(`${BASE}/authorize`);
	const query = {
		client_id: clientId,
		response_type: "code",
		code_challenge_method: "S256",
		redirect_uri: REDIRECT,
		code_challenge: challenge(verifier),
		state: "rt",
		resource: resourceUrl(BASE),
		scope: "omc:read omc:exec",
	};
	for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);

	const page = authorizeGet(url, c);
	expect(page.status).toBe(200);
	const body: Record<string, string[]> = {};
	for (const attrs of formInputs(await page.text())) {
		const name = attrs.get("name");
		if (!name) continue;
		const type = attrs.get("type");
		if (type === "hidden" || (type === "checkbox" && attrs.has("checked"))) {
			(body[name] ??= []).push(attrs.get("value") ?? "");
		}
	}
	body.pairing = [createPairing(store, clock.t).code];

	const res = await authorizePost(form(body), c);
	expect(res.status).toBe(302);
	const location = new URL(res.headers.get("location") ?? "");
	expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
	expect(location.searchParams.get("state")).toBe("rt");
	const code = location.searchParams.get("code") ?? "";
	expect(code).not.toBe("");

	const tokenRes = await token(
		form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }),
		c,
	);
	expect(tokenRes.status).toBe(200);
});
