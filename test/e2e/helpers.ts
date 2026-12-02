import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../../src/mcp/daemon-client.ts";
import { type Envelope, type PendingUi, paths } from "../../src/protocol.ts";
import { scanStored } from "../../src/daemon/stored.ts";

export const REPO = join(import.meta.dir, "..", "..");

export interface EventsData {
	cursor: number;
	events: unknown[];
	pendingUi: PendingUi[];
}

/** Fresh OMC_HOME with a daemon started on it (detached, as autostart does); returns a client bound to it. */
export async function setupHome(): Promise<{ home: string; client: DaemonClient }> {
	const home = mkdtempSync(join(tmpdir(), "omc-e2e-"));
	const child = spawn(process.execPath, [join(REPO, "src", "daemon", "main.ts")], {
		detached: true,
		stdio: "ignore",
		env: { ...process.env, OMC_HOME: home },
	});
	child.unref();
	const client = new DaemonClient(home);
	const deadline = Date.now() + 30_000;
	while (!existsSync(paths(home).secrets)) {
		if (Date.now() >= deadline) throw new Error("daemon did not write secrets.json");
		await Bun.sleep(100);
	}
	return { home, client };
}

/** Unwraps an op envelope; a failed op throws with the daemon's message. */
export function data<T>(env: Envelope): T {
	if (!env.ok) throw new Error(env.error ?? "op failed");
	return env.data as T;
}

/** Long-polls `events` until a pending dialog matches `pred`. */
export async function waitUi(
	client: DaemonClient,
	chat: string,
	sessionId: string,
	pred: (p: PendingUi) => boolean,
	deadlineMs = 600_000,
): Promise<PendingUi> {
	let cursor = 0;
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline) {
		const d = data<EventsData>(await client.call(chat, "events", { sessionId, cursor, wait_ms: 5000 }));
		cursor = d.cursor;
		const hit = d.pendingUi.find(pred);
		if (hit) return hit;
	}
	throw new Error("timed out waiting for pending UI");
}

export function readIfExists(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/** Kills the tmux server we started and the daemon listening on this OMC_HOME. */
export function teardown(home: string, tmuxName?: string): void {
	if (tmuxName) {
		try {
			execFileSync("tmux", ["-L", tmuxName, "kill-server"], { stdio: "ignore" });
		} catch {
			// server already gone
		}
	}
	let pids: number[] = [];
	try {
		pids = execFileSync("lsof", ["-t", paths(home).socket], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
			.split("\n")
			.map(Number)
			.filter((p) => p > 0 && p !== process.pid);
	} catch {
		// no socket: daemon not running
	}
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// exited
		}
	}
}
/**
 * Deletes stored omp sessions whose cwd is one of `dirs` or inside it. e2e runs spawn real omp sessions,
 * which write to the real ~/.omp store, so each test removes its own. Call before the dirs are removed.
 */
export async function removeStoredUnder(...dirs: string[]): Promise<number> {
	const prefixes = dirs.flatMap((d) => (existsSync(d) ? [d, realpathSync(d)] : [d]));
	let removed = 0;
	for (const s of await scanStored(Number.POSITIVE_INFINITY)) {
		if (prefixes.some((p) => s.cwd === p || s.cwd.startsWith(`${p}/`))) {
			rmSync(s.sessionFile, { force: true });
			removed++;
		}
	}
	return removed;
}
