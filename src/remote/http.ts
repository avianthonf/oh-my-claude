import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type CallFn } from "../mcp/daemon-client.ts";
import { CursorTracker, registerTools } from "../mcp/tools.ts";
import type { CallOrigin, ClientOp, Envelope } from "../protocol.ts";
import { AlertLimiter, ipAllowed } from "./allowlist.ts";
import { type RemoteConfig, tailnetTokenValid } from "./config.ts";
import {
	DEFAULT_REDIRECTS,
	type OAuthContext,
	authorizationServerMetadata,
	authorizeGet,
	authorizePost,
	protectedResourceMetadata,
	register,
	resourceUrl,
	revoke,
	token,
	verifyAccess,
} from "./oauth.ts";
import { type Scope, SCOPES, requiredScope } from "./scopes.ts";
import type { OAuthStore } from "./store.ts";

export interface HttpDeps {
	store: OAuthStore;
	/** Current remote.json settings; read per request so `remote allow` takes effect immediately. */
	cfg: () => RemoteConfig;
	/** Public origin of the sidecar funnel, or undefined until the sidecar reports ready. */
	base: () => string | undefined;
	/** Dispatches an op to the daemon, tagged with the transport and remote identity it came from. */
	call: RemoteCallFn;
	/** Operator-facing notice: live omp sessions and inbox. Never receives secrets. */
	notify: (text: string) => void;
	audit: (entry: Record<string, unknown>) => void;
	now?: () => number;
	limiter?: AlertLimiter;
}

export type RemoteCallFn = (chat: string, op: ClientOp, args: Record<string, unknown>, origin: CallOrigin) => Promise<Envelope>;

const FUNNEL_UNCHECKED = ["/authorize", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"];

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
	});
}

function bearerOf(req: Request): string {
	const header = req.headers.get("authorization") ?? "";
	return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
}

function forbidden(chat: string, error: string): Envelope {
	return { ok: false, chat, error, inbox: [] };
}

/** Wraps `call` so an OAuth token can only run ops inside its granted scopes. */
export function scopedCall(call: CallFn, granted: readonly Scope[]): CallFn {
	return async (chat, op, args) => {
		const needed = requiredScope(op, args);
		if (!granted.includes(needed)) return forbidden(chat, `insufficient_scope: token lacks ${needed}`);
		return call(chat, op, args);
	};
}

/** Serves one stateless MCP request. A fresh server per request keeps no per-client state between calls. */
async function serveMcp(req: Request, call: CallFn, disabled: readonly string[]): Promise<Response> {
	const server = new McpServer({ name: "oh-my-claude", version: "0.1.0" });
	registerTools(server, call, new CursorTracker(), disabled);
	const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
	await server.connect(transport);
	return transport.handleRequest(req);
}

function unauthorized(base: string): Response {
	return json({ error: "invalid_token" }, 401, {
		"www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
	});
}

/**
 * Tailnet path: no OAuth. Requires the sidecar-set identity headers to match remote.json's users or tags,
 * and a valid tailnet bearer. Grants every scope.
 */
async function tailnetRequest(req: Request, deps: HttpDeps): Promise<Response> {
	const url = new URL(req.url);
	if (url.pathname !== "/mcp") return json({ error: "not_found" }, 404);
	const cfg = deps.cfg();
	const user = req.headers.get("x-omc-tailnet-user") ?? "";
	const tags = (req.headers.get("x-omc-tailnet-tags") ?? "").split(",").map(t => t.trim()).filter(Boolean);
	const identified = (user !== "" && cfg.tailnetUsers.includes(user)) || tags.some(t => cfg.tailnetTags.includes(t));
	if (!identified || !tailnetTokenValid(cfg, bearerOf(req))) {
		deps.audit({ kind: "tailnet_denied", user, tags });
		return json({ error: "unauthorized" }, 401);
	}
	const ip = req.headers.get("x-forwarded-for")?.trim();
	const origin: CallOrigin = { via: "tailnet", user: user || tags.join(","), ...(ip ? { ip } : {}) };
	return serveMcp(req, scopedCall((chat, op, args) => deps.call(chat, op, args, origin), SCOPES), cfg.disabledTools);
}

/** Funnel path: IP allowlist, then OAuth endpoints or bearer-authenticated /mcp. */
async function funnelRequest(req: Request, deps: HttpDeps, ip: string): Promise<Response> {
	const url = new URL(req.url);
	const now = deps.now?.() ?? Date.now();
	const base = deps.base();
	if (!base) return json({ error: "temporarily_unavailable" }, 503);

	const cfg = deps.cfg();
	const checked = !FUNNEL_UNCHECKED.some(p => url.pathname === p || url.pathname.startsWith(`${p}/`));
	if (checked && !ipAllowed(ip, cfg.allow)) {
		deps.audit({ kind: "ip_blocked", ip, path: url.pathname, mode: cfg.allowMode });
		const bearer = bearerOf(req);
		if (bearer && verifyAccess(deps.store, bearer, resourceUrl(base), now)) {
			const limiter = deps.limiter ?? (deps.limiter = new AlertLimiter());
			if (limiter.allow(ip, now)) {
				deps.notify(`Blocked remote request from ${ip} carrying a valid token. To allow: oh-my-claude remote allow ${ip}/32`);
				deps.audit({ kind: "ip_alert", ip });
			}
		}
		if (cfg.allowMode === "enforce") return json({ error: "forbidden" }, 403);
	}

	const ctx: OAuthContext = {
		store: deps.store,
		now: () => deps.now?.() ?? Date.now(),
		base,
		redirectAllowlist: DEFAULT_REDIRECTS,
		notify: deps.notify,
		audit: deps.audit,
	};
	switch (url.pathname) {
		case "/.well-known/oauth-protected-resource":
			return protectedResourceMetadata(base);
		case "/.well-known/oauth-authorization-server":
			return authorizationServerMetadata(base);
		case "/register":
			return req.method === "POST" ? register(req, ctx) : json({ error: "method_not_allowed" }, 405);
		case "/authorize":
			if (req.method === "GET") return authorizeGet(url, ctx);
			if (req.method === "POST") return authorizePost(req, ctx);
			return json({ error: "method_not_allowed" }, 405);
		case "/token":
			return req.method === "POST" ? token(req, ctx) : json({ error: "method_not_allowed" }, 405);
		case "/revoke":
			return req.method === "POST" ? revoke(req, ctx) : json({ error: "method_not_allowed" }, 405);
		case "/mcp": {
			const verified = verifyAccess(deps.store, bearerOf(req), resourceUrl(base), now);
			if (!verified) return unauthorized(base);
			const origin: CallOrigin = { via: "funnel", clientId: verified.clientId, ip };
			return serveMcp(req, scopedCall((chat, op, args) => deps.call(chat, op, args, origin), verified.scopes), cfg.disabledTools);
		}
		default:
			return json({ error: "not_found" }, 404);
	}
}

/**
 * Builds the fetch handler for the daemon's unix-socket HTTP server. The sidecar is the only peer; it sets
 * X-Omc-Via on every request and strips client-supplied X-Omc-* and forwarding headers.
 */
export function createHandler(deps: HttpDeps): (req: Request) => Promise<Response> {
	const limiter = deps.limiter ?? new AlertLimiter();
	return async req => {
		const via = req.headers.get("x-omc-via");
		if (via === "tailnet") return tailnetRequest(req, deps);
		if (via !== "funnel") return json({ error: "forbidden" }, 403);
		// The sidecar sets X-Forwarded-For to the funnel peer IP; anything else is a bypass attempt.
		const ip = req.headers.get("x-forwarded-for")?.trim() ?? "";
		if (!ip || ip.includes(",")) return json({ error: "forbidden" }, 403);
		return funnelRequest(req, { ...deps, limiter }, ip);
	};
}
