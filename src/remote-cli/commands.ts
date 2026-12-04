import { existsSync } from "node:fs";
import { DaemonClient } from "../mcp/daemon-client.ts";
import { paths } from "../protocol.ts";
import { type SidecarError, connectorURL, fixLinesFor } from "./fixes.ts";
import { installSidecar, sidecarPath } from "./install.ts";

/** Sidecar state as the daemon reports it through the `remote` control op. */
export interface RemoteStatus {
	enabled: boolean;
	hostname: string;
	allow: string[];
	allowMode: string;
	tailnetUsers?: string[];
	tailnetTags?: string[];
	tailnetTokenSet?: boolean;
	connectors?: number;
	sidecar: {
		state: "stopped" | "starting" | "needs_login" | "ready" | "error";
		authURL?: string;
		url?: string;
		tailnetAddr?: string;
		error?: SidecarError;
	};
}

/** Invokes one `remote` action on the daemon; rejects on an error envelope. */
export type RemoteCall = (action: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface Deps {
	call: RemoteCall;
	print: (line: string) => void;
	root: string;
	version: string;
	env?: Record<string, string | undefined>;
	install?: (opts: { root: string; version: string }) => Promise<string>;
	sleep?: (ms: number) => Promise<void>;
	/** Max wait for the sidecar to reach ready/error during setup. */
	setupTimeoutMs?: number;
}

const POLL_MS = 1000;
const SETUP_TIMEOUT_MS = 5 * 60_000;

/** Daemon-backed `remote` op over a CLI-role connection, which keeps the daemon alive while in use. */
export function daemonCall(): RemoteCall {
	const client = new DaemonClient(paths().root, "cli");
	return async (action, args = {}) => {
		const env = await client.call("cli", "remote", { action, ...args });
		if (!env.ok) throw new Error(env.error ?? `remote ${action} failed`);
		return env.data;
	};
}

/** Default daemon-backed deps for the CLI entry point. */
export function defaultDeps(version: string, print: (line: string) => void = console.log): Deps {
	return { call: daemonCall(), print, root: paths().state, version };
}

function printStatus(s: RemoteStatus, print: (line: string) => void): void {
	print(`remote: ${s.enabled ? "enabled" : "disabled"} (hostname ${s.hostname}, allow ${s.allow.join(", ") || "none"}, mode ${s.allowMode})`);
	print(`sidecar: ${s.sidecar.state}`);
	if (s.sidecar.url) print(`connector: ${connectorURL(s.sidecar.url)}`);
}

/** Setup-time progress: the last sign-in URL shown and whether the waiting line was printed. */
export interface SignInView {
	url?: string;
	waiting: boolean;
}

/** Prints the outcome of a sidecar state; returns true once it is terminal (ready or error). */
function reportSidecar(s: RemoteStatus, print: (line: string) => void, view: SignInView, tty: boolean): boolean {
	const { state, authURL, error } = s.sidecar;
	if (state === "needs_login" && authURL && authURL !== view.url) {
		if (tty && view.url) process.stdout.write("\r\x1b[K");
		view.url = authURL;
		print(`sign in: ${authURL}`);
	}
	if (state === "needs_login" && !view.waiting) {
		view.waiting = true;
		print("waiting for you to sign in…");
	}

	if (state === "error") {
		if (error) for (const line of fixLinesFor(error)) print(line);
		else print("sidecar failed; run `oh-my-claude remote status`");
		return true;
	}
	if (state === "ready") {
		print(`ready: connector URL ${connectorURL(s.sidecar.url ?? "")}`);
		return true;
	}
	return false;
}

export interface EnableOpts {
	call: RemoteCall;
	print: (line: string) => void;
	sleep?: (ms: number) => Promise<void>;
	/** Max wait for the sidecar to reach ready/error. */
	timeoutMs?: number;
}

/** Enables remote access and polls the sidecar until ready or error. Resolves the last status, or undefined on timeout. */
export async function enableAndWait(opts: EnableOpts): Promise<RemoteStatus | undefined> {
	const sleep = opts.sleep ?? Bun.sleep;
	const deadline = Date.now() + (opts.timeoutMs ?? SETUP_TIMEOUT_MS);
	const view: SignInView = { waiting: false };
	const tty = Boolean(process.stdout.isTTY);
	let status = (await opts.call("enable")) as RemoteStatus;
	for (;;) {
		if (reportSidecar(status, opts.print, view, tty)) return status;
		if (Date.now() >= deadline) return undefined;
		await sleep(POLL_MS);
		status = (await opts.call("status")) as RemoteStatus;
	}
}

/** Installs the sidecar (unless OMC_TSNET_BIN supplies one), enables remote, and waits for ready/error. */
export async function setup(deps: Deps): Promise<number> {
	const env = deps.env ?? process.env;
	if (env.OMC_TSNET_BIN) deps.print(`using OMC_TSNET_BIN=${env.OMC_TSNET_BIN}`);
	else if (!deps.install && existsSync(sidecarPath(deps.root, {}))) deps.print(`using installed sidecar: ${sidecarPath(deps.root, {})}`);
	else {
		const install = deps.install ?? ((o) => installSidecar(o));
		const bin = await install({ root: deps.root, version: deps.version });
		deps.print(`installed sidecar: ${bin}`);
	}
	const status = await enableAndWait({ call: deps.call, print: deps.print, sleep: deps.sleep, timeoutMs: deps.setupTimeoutMs });
	if (!status) {
		deps.print("timed out waiting for the sidecar; run `oh-my-claude remote status`");
		return 1;
	}
	return status.sidecar.state === "ready" ? 0 : 1;
}

/** Dispatches `oh-my-claude remote <sub> [args]`; returns the process exit code. */
export async function runRemote(argv: string[], deps: Deps): Promise<number> {
	const [sub, ...rest] = argv;
	const { print } = deps;
	switch (sub) {
		case "setup":
			return setup(deps);
		case "enable":
		case "disable":
		case "status": {
			const s = (await deps.call(sub)) as RemoteStatus;
			printStatus(s, print);
			return 0;
		}
		case "pair": {
			const p = (await deps.call("pair")) as { code: string; expiresAt: string };
			print(`pairing code: ${p.code}`);
			print(`expires: ${p.expiresAt} (one use; 5 failed attempts lock pairing for 15 min)`);
			return 0;
		}
		case "allow": {
			const cidr = rest[0];
			if (!cidr || !isCidr(cidr)) {
				print("usage: oh-my-claude remote allow <cidr>  (e.g. 203.0.113.7/32)");
				return 2;
			}
			const r = (await deps.call("allow", { cidr })) as { allow: string[] };
			print(`allowed: ${r.allow.join(", ")}`);
			return 0;
		}
		case "token": {
			const r = (await deps.call("token")) as { token: string };
			print(`tailnet bearer token (shown once; stored hashed): ${r.token}`);
			return 0;
		}
		case "revoke": {
			if (!rest.includes("--all")) {
				print("usage: oh-my-claude remote revoke --all");
				return 2;
			}
			const r = (await deps.call("revoke", { all: true })) as { revoked: number };
			print(`revoked ${r.revoked} credential(s)`);
			return 0;
		}
		default:
			print("usage: oh-my-claude remote setup|enable|disable|status|pair|allow <cidr>|token|revoke --all");
			return sub ? 2 : 0;
	}
}

/** IPv4 CIDR with prefix 0–32; the daemon validates the address family and range again. */
export function isCidr(s: string): boolean {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(s);
	if (!m) return false;
	const octets = m.slice(1, 5).map(Number);
	const prefix = Number(m[5]);
	return octets.every((o) => o <= 255) && prefix <= 32;
}
