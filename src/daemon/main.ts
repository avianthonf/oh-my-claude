import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { paths, SHUTDOWN_GRACE_MS, stateRoot } from "../protocol.ts";
import { migrateState } from "../durable.ts";
import { startRemote } from "../remote/index.ts";
import { listen } from "./server.ts";
import { type Layout, Daemon } from "./state.ts";
import { tryLock } from "./lock.ts";

// Launched via omp's embedded Bun (BUN_BE_BUN=1); children like `omp collab`/`omp --resume` must run as omp.
delete process.env.BUN_BE_BUN;

export interface Running {
	daemon: Daemon;
	done: Promise<void>;
}

/** Reads the client bearer token, creating a random 0600 token file on first start. */
export function readOrCreateToken(secrets: string): string {
	if (existsSync(secrets)) {
		const { token } = JSON.parse(readFileSync(secrets, "utf8")) as { token: string };
		return token;
	}
	const token = randomBytes(32).toString("hex");
	writeFileSync(secrets, `${JSON.stringify({ token })}\n`, { mode: 0o600 });
	chmodSync(secrets, 0o600);
	return token;
}

/**
 * Starts the daemon under the single-instance lock. Returns null when another daemon holds the lock.
 * `done` resolves after shutdown; the socket is closed and the lock released by then.
 */
export function startDaemon(opts: { root?: string; graceMs?: number } = {}): Running | null {
	const layout: Layout = paths(opts.root);
	mkdirSync(layout.root, { recursive: true, mode: 0o700 });
	const lock = tryLock(layout.lock);
	if (lock === null) return null;
	migrateState({ root: layout.root, state: stateRoot(layout.root) });
	const token = readOrCreateToken(layout.secrets);
	rmSync(layout.socket, { force: true });
	const daemon = new Daemon(layout, opts.graceMs ?? SHUTDOWN_GRACE_MS);
	const server = listen(layout.socket, token, daemon);
	chmodSync(layout.socket, 0o600);
	const remote = startRemote({ root: layout.root, daemon });
	daemon.attachRemote(remote);
	const done = daemon.done.then(() => {
		server.stop();
		remote.stop();
		rmSync(layout.socket, { force: true });
		closeSync(lock);
	});
	return { daemon, done };
}

if (import.meta.main) {
	const running = startDaemon();
	if (!running) process.exit(0);
	const stop = () => void running.daemon.shutdown();
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	// Sessions a draining predecessor stopped for an update; failures are reported to their chats.
	void running.daemon.restoreAfterUpdate();
	await running.done;
	process.exit(0);
}
