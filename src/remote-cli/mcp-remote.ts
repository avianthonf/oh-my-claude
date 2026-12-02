import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { type SidecarError, fixLinesFor } from "./fixes.ts";
import { paths } from "../protocol.ts";
import { sidecarPath } from "./install.ts";

/** The client sidecar must reach `ready` within this window (first run may need a Tailscale login). */
const READY_TIMEOUT_MS = 180_000;
/** Unix socket paths are capped near 104 bytes on macOS; keep the listener path short. */
const SOCKET_NAME = "c.sock";

export interface RemoteMcpOptions {
	/** Tailnet node name of the server (`oh-my-claude` → `oh-my-claude:7443`). */
	remote: string;
	/** Name of the env var holding the bearer token (never the token itself). */
	tokenEnv: string;
	env?: Record<string, string | undefined>;
	/** Tailnet-side target port; the server listens on 7443 for tailnet traffic. */
	port?: number;
}

export interface ClientHandle {
	socket: string;
	stop(): void;
	exited: Promise<number | null>;
}

/**
 * Starts `omc-tsnet client` with ephemeral tsnet state and resolves once it reports ready.
 * Its stdin is held open: the sidecar exits when stdin reaches EOF, so stopping closes it.
 */
export function startClient(opts: { target: string; bin: string; stateDir: string; log: (line: string) => void }): Promise<ClientHandle> {
	const socket = join(opts.stateDir, SOCKET_NAME);
	const child: ChildProcessWithoutNullStreams = spawn(
		opts.bin,
		["client", "--state", opts.stateDir, "--target", opts.target, "--listen", socket],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	const stop = () => {
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	};
	const { promise, resolve, reject } = Promise.withResolvers<ClientHandle>();
	let settled = false;
	const timer = setTimeout(() => {
		fail(new Error(`omc-tsnet client not ready after ${READY_TIMEOUT_MS / 1000}s`));
	}, READY_TIMEOUT_MS);
	const fail = (err: Error) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		stop();
		reject(err);
	};

	let buf = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buf += chunk;
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (!line) continue;
			let ev: { event?: string; authURL?: string; message?: string; code?: SidecarError["code"]; fixURL?: string };
			try {
				ev = JSON.parse(line);
			} catch {
				continue;
			}
			if (ev.event === "needs_login" && ev.authURL) opts.log(`log in to Tailscale to continue: ${ev.authURL}`);
			else if (ev.event === "ready" && !settled) {
				settled = true;
				clearTimeout(timer);
				resolve({ socket, stop, exited });
			} else if (ev.event === "error" && ev.code) {
				for (const l of fixLinesFor({ code: ev.code, message: ev.message ?? "", fixURL: ev.fixURL })) opts.log(l);
				fail(new Error(`omc-tsnet client failed: ${ev.code}`));
			}
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => opts.log(chunk.trimEnd()));
	child.once("error", (err) => fail(err));
	void exited.then((code) => fail(new Error(`omc-tsnet client exited (${code ?? "signal"}) before ready`)));
	return promise;
}

/** Forwards JSON-RPC messages between two transports, unchanged in both directions. */
export function bridge(from: Transport, to: Transport, onError: (err: unknown) => void): void {
	from.onmessage = (msg: JSONRPCMessage) => {
		to.send(msg).catch(onError);
	};
}

/**
 * `oh-my-claude mcp --remote NAME --token-env VAR`: serves stdio MCP to Claude Code by proxying every
 * JSON-RPC message to `http://NAME/mcp` through the client sidecar's unix socket, with a Bearer token.
 */
export async function runRemoteMcp(opts: RemoteMcpOptions): Promise<number> {
	const env = opts.env ?? process.env;
	const token = env[opts.tokenEnv];
	const log = (line: string) => process.stderr.write(`${line}\n`);
	if (!token) {
		log(`oh-my-claude mcp --remote: env var ${opts.tokenEnv} is not set`);
		return 2;
	}
	const bin = sidecarPath(paths().state, env);
	const stateDir = mkdtempSync(join(tmpdir(), "omc-"));
	let handle: ClientHandle | undefined;
	try {
		handle = await startClient({ target: `${opts.remote}:${opts.port ?? 7443}`, bin, stateDir, log });
	} catch (err) {
		log(`oh-my-claude mcp --remote: ${(err as Error).message}`);
		rmSync(stateDir, { recursive: true, force: true });
		return 1;
	}
	const sock = handle.socket;
	const remote = new StreamableHTTPClientTransport(new URL(`http://${opts.remote}/mcp`), {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
		fetch: ((input: string | URL | Request, init?: RequestInit) =>
			fetch(input, { ...init, unix: sock } as RequestInit)) as typeof fetch,
	});
	const stdio = new StdioServerTransport();
	const onError = (err: unknown) => log(`oh-my-claude mcp --remote: ${(err as Error).message ?? err}`);
	remote.onerror = onError;
	bridge(stdio, remote, onError);
	bridge(remote, stdio, onError);

	const { promise, resolve } = Promise.withResolvers<number>();
	const shutdown = (code: number) => {
		void remote.close().catch(() => {});
		handle?.stop();
		rmSync(stateDir, { recursive: true, force: true });
		resolve(code);
	};
	stdio.onclose = () => shutdown(0);
	process.once("SIGINT", () => shutdown(130));
	process.once("SIGTERM", () => shutdown(143));
	await remote.start();
	await stdio.start();
	return promise;
}
