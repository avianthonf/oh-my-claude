import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CallFn } from "../mcp/daemon-client.ts";
import { type ClientCall, type Envelope, paths } from "../protocol.ts";
import { ALERT_INTERVAL_MS, AlertLimiter, validCidr } from "./allowlist.ts";
import { issueTailnetToken, readRemote, type RemoteConfig, writeRemote } from "./config.ts";
import { createHandler } from "./http.ts";
import { createPairing, PAIR_TTL_MS } from "./pairing.ts";
import { connectorCount, revokeAll } from "./oauth.ts";
import { Sidecar, type SidecarStatus } from "./sidecar.ts";
import { defaultStore, type OAuthStore } from "./store.ts";

/** What the remote runtime needs from the daemon. */
export interface RemoteHost {
	handle(call: ClientCall): Promise<Envelope>;
	/** Keeps the daemon alive while a request is in flight; call the returned release when done. */
	hold(): () => void;
	/** Operator-facing notice to live omp sessions and attached chats. */
	notifyAll(text: string): void;
	/** Appends one audit record. */
	auditEntry(entry: Record<string, unknown>): void;
}

/** The daemon's view of the remote runtime: the `remote` op delegates here. */
export interface RemoteAdmin {
	action(args: Record<string, unknown>): Promise<unknown>;
}

export interface Remote extends RemoteAdmin {
	stop(): void;
}

const RECONCILE_MS = 2000;

function sidecarView(status: SidecarStatus): Record<string, unknown> {
	return { state: status.state, authURL: status.authURL, url: status.url, tailnetAddr: status.tailnetAddr, error: status.error };
}

function configView(cfg: RemoteConfig, status: SidecarStatus, connectors: number): Record<string, unknown> {
	return {
		enabled: cfg.enabled,
		hostname: cfg.hostname,
		allow: cfg.allow,
		allowMode: cfg.allowMode,
		tailnetUsers: cfg.tailnetUsers,
		tailnetTags: cfg.tailnetTags,
		tailnetTokenSet: Boolean(cfg.tailnetBearerHash),
		connectors,
		sidecar: sidecarView(status),
	};
}

/**
 * Starts the remote runtime: the HTTP server on `http.sock` for the sidecar to proxy into, and a sidecar
 * supervisor reconciled against remote.json. Synchronous; `stop()` releases the socket and child.
 */
export function startRemote(opts: { root: string; daemon: RemoteHost; now?: () => number; store?: OAuthStore }): Remote {
	const layout = paths(opts.root);
	const now = opts.now ?? Date.now;
	const store = opts.store ?? defaultStore(layout.state);
	const limiter = new AlertLimiter(ALERT_INTERVAL_MS);
	const { daemon } = opts;

	const handler = createHandler({
		store,
		cfg: () => readRemote(layout.state),
		base: () => (sidecar.status().state === "ready" ? sidecar.status().url : undefined),
		call: (chat, op, args, origin) => daemon.handle({ t: "call", id: randomUUID(), chat, op, args, origin }),
		notify: text => daemon.notifyAll(text),
		audit: entry => daemon.auditEntry(entry),
		now,
		limiter,
	});

	mkdirSync(layout.root, { recursive: true, mode: 0o700 });
	rmSync(layout.http, { force: true });
	const server = Bun.serve({
		unix: layout.http,
		fetch: async req => {
			const release = daemon.hold();
			try {
				return await handler(req);
			} finally {
				release();
			}
		},
	});
	chmodSync(layout.http, 0o600);

	let lastState: string | undefined;
	const sidecar = new Sidecar({
		bin: () => process.env.OMC_TSNET_BIN ?? join(layout.binDir, "omc-tsnet"),
		logPath: join(layout.root, "sidecar.log"),
		args: () => {
			const cfg = readRemote(layout.state);
			return ["--state", layout.tsnetDir, "--hostname", cfg.hostname, "--upstream", layout.http];
		},
		onChange: status => {
			if (status.state === lastState) return;
			lastState = status.state;
			if (status.state === "needs_login" && status.authURL) daemon.notifyAll(`Remote setup needs sign-in: ${status.authURL}`);
			if (status.state === "ready" && status.url) daemon.notifyAll(`Remote ready: ${status.url}/mcp`);
			if (status.state === "error" && status.error) daemon.notifyAll(`Remote error (${status.error.code}): ${status.error.message}`);
		},
	});

	let running = false;
	const reconcile = (): void => {
		const enabled = readRemote(layout.state).enabled;
		if (enabled && !running) {
			mkdirSync(layout.tsnetDir, { recursive: true, mode: 0o700 });
			running = true;
			sidecar.start();
		} else if (!enabled && running) {
			running = false;
			sidecar.stop();
		}
	};
	reconcile();
	const timer = setInterval(reconcile, RECONCILE_MS);
	timer.unref();

	const setEnabled = (enabled: boolean): void => {
		const cfg = readRemote(layout.state);
		cfg.enabled = enabled;
		writeRemote(layout.state, cfg);
		reconcile();
	};

	const admin = async (args: Record<string, unknown>): Promise<unknown> => {
		const action = String(args.action ?? "");
		const cfg = readRemote(layout.state);
		switch (action) {
			case "status":
				return configView(cfg, sidecar.status(), connectorCount(store));
			case "enable":
				setEnabled(true);
				return configView(readRemote(layout.state), sidecar.status(), connectorCount(store));
			case "disable":
				setEnabled(false);
				return configView(readRemote(layout.state), sidecar.status(), connectorCount(store));
			case "pair": {
				const { code, expiresAt } = createPairing(store, now());
				return { code, expiresAt: new Date(expiresAt).toISOString(), ttlMs: PAIR_TTL_MS };
			}
			case "allow": {
				const cidr = String(args.cidr ?? "");
				if (!validCidr(cidr)) throw new Error(`invalid CIDR: ${cidr}`);
				if (!cfg.allow.includes(cidr)) cfg.allow.push(cidr);
				writeRemote(layout.state, cfg);
				return { allow: cfg.allow };
			}
			case "token":
				return { token: issueTailnetToken(layout.state) };
			case "revoke": {
				if (args.all !== true) throw new Error("revoke requires all: true");
				const revoked = revokeAll(store);
				cfg.tailnetBearerHash = undefined;
				writeRemote(layout.state, cfg);
				return { revoked };
			}
			default:
				throw new Error(`unknown remote action: ${action}`);
		}
	};

	return {
		action: admin,
		stop(): void {
			clearInterval(timer);
			running = false;
			sidecar.stop();
			server.stop(true);
			rmSync(layout.http, { force: true });
		},
	};
}

