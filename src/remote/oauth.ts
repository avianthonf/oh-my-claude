import { createHash, randomBytes, randomUUID } from "node:crypto";
import { safeEqual, sha256Hex } from "./config.ts";
import { verifyPairing } from "./pairing.ts";
import { type OAuthState, type OAuthStore } from "./store.ts";
import { SCOPES, type Scope, parseScopes } from "./scopes.ts";

export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_IDLE_MS = 90 * 24 * 60 * 60_000;
export const CODE_TTL_MS = 5 * 60_000;
export const DEFAULT_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback"];

/** Per-request context. `base` is the public origin (sidecar funnel URL); `resource` is `${base}/mcp`. */
export interface OAuthContext {
	store: OAuthStore;
	now: () => number;
	base: string;
	redirectAllowlist: string[];
	notify: (text: string) => void;
	audit: (entry: Record<string, unknown>) => void;
}

export function resourceUrl(base: string): string {
	return `${base}/mcp`;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
	});
}

function oauthError(status: number, error: string, description: string): Response {
	return json({ error, error_description: description }, status);
}

function html(body: string, status = 200): Response {
	return new Response(body, {
		status,
		headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action https:; frame-ancestors 'none'" },
	});
}

export function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function b64url(buf: Buffer): string {
	return buf.toString("base64url");
}

function randomSecret(prefix: string): string {
	return `${prefix}${b64url(randomBytes(32))}`;
}

/** PKCE S256: BASE64URL(SHA256(verifier)) must equal the stored challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
	if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9\-._~]+$/.test(verifier)) return false;
	return safeEqual(b64url(createHash("sha256").update(verifier).digest()), challenge);
}

function prune(state: OAuthState, now: number): void {
	for (const [k, v] of Object.entries(state.codes)) if (v.expiresAt <= now) delete state.codes[k];
	for (const [k, v] of Object.entries(state.access)) if (v.expiresAt <= now) delete state.access[k];
	for (const [k, v] of Object.entries(state.refresh)) if (v.idleExpiresAt <= now) delete state.refresh[k];
}

/** Revokes every family: all access and refresh tokens stop working. Returns the number of families revoked. */
export function revokeAll(store: OAuthStore): number {
	const state = store.read();
	let n = 0;
	for (const f of Object.values(state.families)) {
		if (!f.revoked) n += 1;
		f.revoked = true;
	}
	store.write(state);
	return n;
}

/** Connectors authorized with claude.ai: distinct clients holding at least one unrevoked token family. */
export function connectorCount(store: OAuthStore): number {
	const state = store.read();
	return new Set(Object.values(state.families).filter(f => !f.revoked).map(f => f.clientId)).size;
}

// ─── metadata ───────────────────────────────────────────────────────────────

export function protectedResourceMetadata(base: string): Response {
	return json({
		resource: resourceUrl(base),
		authorization_servers: [base],
		bearer_methods_supported: ["header"],
		scopes_supported: [...SCOPES],
	});
}

export function authorizationServerMetadata(base: string): Response {
	return json({
		issuer: base,
		authorization_endpoint: `${base}/authorize`,
		token_endpoint: `${base}/token`,
		registration_endpoint: `${base}/register`,
		revocation_endpoint: `${base}/revoke`,
		scopes_supported: [...SCOPES],
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none"],
	});
}

// ─── dynamic client registration (RFC 7591) ─────────────────────────────────

export async function register(req: Request, ctx: OAuthContext): Promise<Response> {
	let body: { client_name?: unknown; redirect_uris?: unknown };
	try {
		body = (await req.json()) as typeof body;
	} catch {
		return oauthError(400, "invalid_client_metadata", "body must be JSON");
	}
	const uris = body.redirect_uris;
	if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u): u is string => typeof u === "string")) {
		return oauthError(400, "invalid_redirect_uri", "redirect_uris must be a non-empty array of strings");
	}
	if (!uris.every(u => ctx.redirectAllowlist.includes(u))) {
		return oauthError(400, "invalid_redirect_uri", "redirect_uri is not on the allowlist");
	}
	const clientName = typeof body.client_name === "string" && body.client_name ? body.client_name.slice(0, 100) : "client";
	const clientId = randomUUID();
	const state = ctx.store.read();
	state.clients[clientId] = { clientName, redirectUris: uris, createdAt: ctx.now() };
	ctx.store.write(state);
	ctx.audit({ event: "client_registered", clientId, clientName });
	return json(
		{
			client_id: clientId,
			client_id_issued_at: Math.floor(ctx.now() / 1000),
			client_name: clientName,
			redirect_uris: uris,
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		},
		201,
	);
}

// ─── authorize (consent) ────────────────────────────────────────────────────

interface AuthzParams {
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	state: string;
	scope: string;
	resource: string;
}

/** Validates the authorization request. Returns a page-level error (no redirect target) or the params. */
function parseAuthz(
	get: (key: string) => string | null,
	state: OAuthState,
	ctx: OAuthContext,
): { error: string } | { params: AuthzParams; client: { clientName: string } } {
	const clientId = get("client_id") ?? "";
	const client = state.clients[clientId];
	if (!client) return { error: "unknown client" };
	const redirectUri = get("redirect_uri") ?? "";
	if (!client.redirectUris.includes(redirectUri)) return { error: "redirect_uri does not match the registered client" };
	if (get("response_type") !== "code") return { error: "response_type must be code" };
	if (get("code_challenge_method") !== "S256") return { error: "code_challenge_method must be S256" };
	const codeChallenge = get("code_challenge") ?? "";
	if (!codeChallenge) return { error: "code_challenge is required" };
	const resource = get("resource") ?? resourceUrl(ctx.base);
	if (resource !== resourceUrl(ctx.base)) return { error: "resource does not match this server" };
	return {
		client: { clientName: client.clientName },
		params: { clientId, redirectUri, codeChallenge, state: get("state") ?? "", scope: get("scope") ?? "", resource },
	};
}

function consentPage(p: AuthzParams, clientName: string, requested: Scope[], error?: string): string {
	const boxes = requested
		.map(s => `<label><input type="checkbox" name="scope" value="${s}" checked> ${s}</label><br>`)
		.join("\n");
	const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>Authorize ${escapeHtml(clientName)}</title></head><body>
<h1>Connect ${escapeHtml(clientName)} to oh-my-claude</h1>
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/authorize">
${hidden("response_type", "code")}${hidden("code_challenge_method", "S256")}${hidden("client_id", p.clientId)}${hidden("redirect_uri", p.redirectUri)}${hidden("code_challenge", p.codeChallenge)}${hidden("state", p.state)}${hidden("resource", p.resource)}${hidden("requested_scope", p.scope)}
<p>Permissions:</p>
${boxes}
<p><label>Pairing code (from <code>oh-my-claude remote pair</code>): <input name="pairing" autocomplete="off" required></label></p>
<button type="submit">Authorize</button>
</form></body></html>`;
}

function requestedScopes(scope: string): Scope[] {
	const asked = parseScopes(scope);
	return asked.length > 0 ? asked : [...SCOPES];
}

export function authorizeGet(url: URL, ctx: OAuthContext): Response {
	const state = ctx.store.read();
	const parsed = parseAuthz(k => url.searchParams.get(k), state, ctx);
	if ("error" in parsed) return html(`<p>${escapeHtml(parsed.error)}</p>`, 400);
	return html(consentPage(parsed.params, parsed.client.clientName, requestedScopes(parsed.params.scope)));
}

export async function authorizePost(req: Request, ctx: OAuthContext): Promise<Response> {
	const form = await req.formData();
	const get = (k: string) => {
		const v = form.get(k);
		return typeof v === "string" ? v : null;
	};
	const state = ctx.store.read();
	// 'scope' is the checkbox name in the consent form; the requested scope string travels as requested_scope.
	const parsed = parseAuthz(k => (k === "scope" ? get("requested_scope") : get(k)), state, ctx);
	if ("error" in parsed) return html(`<p>${escapeHtml(parsed.error)}</p>`, 400);
	const { params, client } = parsed;
	const requested = requestedScopes(get("requested_scope") ?? "");
	const granted = form.getAll("scope").filter((s): s is Scope => typeof s === "string" && (requested as string[]).includes(s));
	if (granted.length === 0) {
		return html(consentPage(params, client.clientName, requested, "Select at least one permission."), 400);
	}
	const check = verifyPairing(ctx.store, get("pairing") ?? "", ctx.now());
	if (!check.ok) {
		ctx.audit({ event: "pairing_failed", clientId: params.clientId, reason: check.reason });
		const msg =
			check.reason === "locked"
				? "Pairing is locked after too many failed attempts. Try again later."
				: "Pairing code not accepted. Run `oh-my-claude remote pair` for a new code.";
		return html(consentPage(params, client.clientName, requested, msg), check.reason === "locked" ? 429 : 400);
	}
	const code = randomSecret("omc_ac_");
	const next = ctx.store.read();
	prune(next, ctx.now());
	next.codes[sha256Hex(code)] = {
		clientId: params.clientId,
		redirectUri: params.redirectUri,
		codeChallenge: params.codeChallenge,
		scopes: granted,
		audience: params.resource,
		expiresAt: ctx.now() + CODE_TTL_MS,
	};
	ctx.store.write(next);
	ctx.notify(`Claude connector authorized: ${client.clientName}`);
	ctx.audit({ event: "authorized", clientId: params.clientId, clientName: client.clientName, scopes: granted });
	const target = new URL(params.redirectUri);
	target.searchParams.set("code", code);
	if (params.state) target.searchParams.set("state", params.state);
	return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
}

// ─── token endpoint ─────────────────────────────────────────────────────────

interface Issued {
	access_token: string;
	token_type: "Bearer";
	expires_in: number;
	refresh_token: string;
	scope: string;
}

/** Issues one access and one refresh token in `familyId`; only digests are stored. */
function issue(state: OAuthState, familyId: string, clientId: string, scopes: string[], audience: string, now: number): Issued {
	const access = randomSecret("omc_at_");
	const refresh = randomSecret("omc_rt_");
	state.access[sha256Hex(access)] = { familyId, clientId, scopes, audience, expiresAt: now + ACCESS_TTL_MS };
	state.refresh[sha256Hex(refresh)] = { familyId, clientId, scopes, audience, idleExpiresAt: now + REFRESH_IDLE_MS, rotated: false };
	return {
		access_token: access,
		token_type: "Bearer",
		expires_in: Math.floor(ACCESS_TTL_MS / 1000),
		refresh_token: refresh,
		scope: scopes.join(" "),
	};
}

export async function token(req: Request, ctx: OAuthContext): Promise<Response> {
	const form = await req.formData();
	const get = (k: string) => {
		const v = form.get(k);
		return typeof v === "string" ? v : "";
	};
	const now = ctx.now();
	const state = ctx.store.read();
	prune(state, now);
	const grant = get("grant_type");
	if (grant === "authorization_code") {
		const key = sha256Hex(get("code"));
		const rec = state.codes[key];
		delete state.codes[key];
		if (!rec || rec.expiresAt <= now) {
			ctx.store.write(state);
			return oauthError(400, "invalid_grant", "code is invalid, expired or already used");
		}
		if (rec.clientId !== get("client_id") || rec.redirectUri !== get("redirect_uri")) {
			ctx.store.write(state);
			return oauthError(400, "invalid_grant", "client or redirect_uri does not match the code");
		}
		if (!pkceMatches(get("code_verifier"), rec.codeChallenge)) {
			ctx.store.write(state);
			ctx.audit({ event: "pkce_failed", clientId: rec.clientId });
			return oauthError(400, "invalid_grant", "code_verifier does not match");
		}
		const familyId = randomUUID();
		state.families[familyId] = { clientId: rec.clientId, revoked: false };
		const out = issue(state, familyId, rec.clientId, rec.scopes, rec.audience, now);
		ctx.store.write(state);
		ctx.audit({ event: "token_issued", clientId: rec.clientId, familyId });
		return json(out);
	}
	if (grant === "refresh_token") {
		const key = sha256Hex(get("refresh_token"));
		const rec = state.refresh[key];
		if (!rec) {
			ctx.store.write(state);
			return oauthError(400, "invalid_grant", "refresh_token is invalid or expired");
		}
		const family = state.families[rec.familyId];
		if (!family || family.revoked) {
			ctx.store.write(state);
			return oauthError(400, "invalid_grant", "refresh_token is revoked");
		}
		if (rec.rotated) {
			family.revoked = true;
			ctx.store.write(state);
			ctx.audit({ event: "refresh_reuse_revoked_family", clientId: rec.clientId, familyId: rec.familyId });
			return oauthError(400, "invalid_grant", "refresh_token reuse detected; the token family was revoked");
		}
		if (rec.idleExpiresAt <= now) {
			ctx.store.write(state);
			return oauthError(400, "invalid_grant", "refresh_token expired after 90 days unused");
		}
		if (get("client_id") && get("client_id") !== rec.clientId) {
			ctx.store.write(state);
			return oauthError(400, "invalid_grant", "client_id does not match the refresh token");
		}
		rec.rotated = true;
		const out = issue(state, rec.familyId, rec.clientId, rec.scopes, rec.audience, now);
		ctx.store.write(state);
		return json(out);
	}
	ctx.store.write(state);
	return oauthError(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

// ─── revoke (RFC 7009) ──────────────────────────────────────────────────────

export async function revoke(req: Request, ctx: OAuthContext): Promise<Response> {
	const form = await req.formData();
	const t = form.get("token");
	const state = ctx.store.read();
	if (typeof t === "string" && t) {
		const key = sha256Hex(t);
		const familyId = state.refresh[key]?.familyId ?? state.access[key]?.familyId;
		if (familyId && state.families[familyId]) {
			state.families[familyId]!.revoked = true;
			ctx.audit({ event: "revoked", familyId });
		}
	}
	ctx.store.write(state);
	return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
}

// ─── access token verification ──────────────────────────────────────────────

export interface Verified {
	clientId: string;
	familyId: string;
	scopes: Scope[];
}

/** Checks an opaque access token: exists, not expired, family live, audience equal to this resource. */
export function verifyAccess(store: OAuthStore, presented: string, audience: string, now: number): Verified | null {
	if (!presented) return null;
	const state = store.read();
	const rec = state.access[sha256Hex(presented)];
	if (!rec || rec.expiresAt <= now || rec.audience !== audience) return null;
	if (state.families[rec.familyId]?.revoked !== false) return null;
	return { clientId: rec.clientId, familyId: rec.familyId, scopes: rec.scopes as Scope[] };
}
