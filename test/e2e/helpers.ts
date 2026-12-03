import { afterAll, expect } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../../src/mcp/daemon-client.ts";
import { type Envelope, type PendingUi, paths } from "../../src/protocol.ts";
import { scanStored } from "../../src/daemon/stored.ts";

export const REPO = join(import.meta.dir, "..", "..");
// Every omp an E2E starts (tmux, PTY, shim) runs this checkout's extension, not the installed plugin copy.
process.env.OMC_EXTENSION_ENTRY = join(REPO, "src", "extension", "index.ts");

export interface EventsData {
	cursor: number;
	events: unknown[];
	pendingUi: PendingUi[];
}

/** Starts a detached daemon on `home` (as autostart does) and returns a client bound to it. */
export async function startDaemon(home: string): Promise<DaemonClient> {
	const child = spawn(process.execPath, [join(REPO, "src", "daemon", "main.ts")], {
		detached: true,
		stdio: "ignore",
		env: { ...process.env, OMC_HOME: home },
	});
	trackPid(child.pid);
	child.unref();
	const client = new DaemonClient(home);
	const deadline = Date.now() + 30_000;
	while (!existsSync(paths(home).secrets)) {
		if (Date.now() >= deadline) throw new Error("daemon did not write secrets.json");
		await Bun.sleep(100);
	}
	return client;
}

/** Fresh OMC_HOME with a daemon started on it; returns a client bound to it. */
export async function setupHome(): Promise<{ home: string; client: DaemonClient }> {
	const home = mkdtempSync(join(tmpdir(), "omc-e2e-"));
	trackHome(home);
	return { home, client: await startDaemon(home) };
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

/** Every temp OMC_HOME and every detached child pid the E2Es started; reaped by `installReaper`. */
const homes = new Set<string>();
const pids = new Set<number>();

export function trackHome(home: string): void {
	homes.add(home);
}

export function trackPid(pid: number | undefined): void {
	if (pid) pids.add(pid);
}

/** Pids of processes whose environment names one of our temp homes: the daemon and everything it spawned. */
function survivors(): number[] {
	if (homes.size === 0 && pids.size === 0) return [];
	const ps = execFileSync("ps", ["eww", "-A", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 });
	const found = new Set<number>();
	for (const line of ps.split("\n")) {
		const pid = Number.parseInt(line, 10);
		if (!(pid > 0) || pid === process.pid) continue;
		if ([...homes].some((h) => line.includes(`OMC_HOME=${h} `) || line.endsWith(`OMC_HOME=${h}`))) found.add(pid);
	}
	for (const pid of pids) {
		try {
			process.kill(pid, 0);
			found.add(pid);
		} catch {
			// gone
		}
	}
	return [...found];
}

function killAll(list: number[], signal: NodeJS.Signals): void {
	for (const pid of list) {
		for (const target of [-pid, pid]) {
			try {
				// Detached children lead their own process group; the group kill takes their descendants too.
				process.kill(target, signal);
			} catch {
				// not a group leader, or gone
			}
		}
	}
}

/** Stops every tracked daemon and child: SIGTERM, then SIGKILL after 10s. Returns what still survives. */
export async function reapAll(): Promise<number[]> {
	for (const h of homes) teardown(h);
	killAll(survivors(), "SIGTERM");
	const deadline = Date.now() + 10_000;
	while (survivors().length > 0 && Date.now() < deadline) await Bun.sleep(200);
	killAll(survivors(), "SIGKILL");
	await Bun.sleep(300);
	return survivors();
}

/**
 * Registers a file-level afterAll that reaps everything this file started, even after a failed or timed-out
 * test, and asserts that no process from a temp OMC_HOME survives.
 */
export function installReaper(): void {
	afterAll(async () => {
		const left = await reapAll();
		homes.clear();
		pids.clear();
		expect(left).toEqual([]);
	}, 30_000);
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
