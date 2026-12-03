import { afterAll, expect } from "bun:test";
import { MOCK_KEY, MOCK_KEY_ENV, MOCK_PROVIDER, startMock, stopMock } from "./mock-model.ts";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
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
	requireMock();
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

/** Env that makes an omp started by this process use the scripted mock (its own agent dir and key). */
export function mockEnv(): Record<string, string> {
	return { PI_CODING_AGENT_DIR: startMock().agentDir, [MOCK_KEY_ENV]: MOCK_KEY };
}

/** `env K=V …` prefix for a tmux command string, carrying the mock env plus `extra`. */
export function tmuxEnv(extra: Record<string, string> = {}): string {
	return ["env", ...Object.entries({ ...mockEnv(), ...extra }).map(([k, v]) => `${k}=${v}`)].join(" ");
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


/**
 * Throws unless this process's omp children (daemon, tmux, PTY) use the scripted mock's agent dir.
 * Every helper that starts a daemon or omp calls this first, so no E2E can reach a real model.
 */
export function requireMock(): void {
	const m = startMock();
	if (process.env.PI_CODING_AGENT_DIR !== m.agentDir) {
		throw new Error(`E2E refuses to run: PI_CODING_AGENT_DIR is ${process.env.PI_CODING_AGENT_DIR ?? "unset"}, not the mock agent dir`);
	}
}

/** Throws unless the session's current model is the mock provider (checked after every open or attach). */
export async function assertMockBound(client: DaemonClient, chat: string, sessionId: string): Promise<void> {
	const state = data<{ model?: { provider?: string } }>(await client.call(chat, "rpc_raw", { sessionId, frame: { type: "get_state" } }));
	if (state.model?.provider !== MOCK_PROVIDER) {
		throw new Error(`session ${sessionId} is bound to ${state.model?.provider ?? "no model"}, not ${MOCK_PROVIDER}`);
	}
}

/** Fresh OMC_HOME with a daemon started on it; returns a client bound to it. Removed by the file's reaper. */
export async function setupHome(): Promise<{ home: string; client: DaemonClient }> {
	// Fails before anything starts unless the mock agent dir is this process's PI_CODING_AGENT_DIR.
	requireMock();
	const home = mkdtempSync(join(tmpdir(), "omc-e2e-"));
	trackHome(home);
	return { home, client: await startDaemon(home) };
}

/** Unwraps an op envelope; a failed op throws with the daemon's message. */
export function data<T>(env: Envelope): T {
	if (!env.ok) throw new Error(env.error ?? "op failed");
	return env.data as T;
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
		// Homes go only after their daemons are dead; their omp sessions go with them.
		const done = [...homes];
		homes.clear();
		pids.clear();
		await cleanupTemp(...done);
		// An omp that was still exiting during a test's cleanup may have written its session again: sweep once more.
		await removeTestSessions(...created.splice(0), ...done);
		// bun test fires no process "exit" hooks: the mock and its agent dir go with the file's daemons.
		// An omp still exiting may write its n-gram predictor under the agent dir: sweep once more.
		const mockRoot = stopMock();
		if (mockRoot) {
			await Bun.sleep(2000);
			rmSync(mockRoot, { recursive: true, force: true });
		}
		expect(left).toEqual([]);
	}, 30_000);
}

/** Temp dirs this file created with `tempDir` and has not cleaned up yet. */
const temps: string[] = [];
/** Every dir this file created, kept until the reaper's final session sweep. */
const created: string[] = [];

/** `mkdtemp` under the OS temp dir, removed (with every omp session started in it) by `cleanupTemp`. */
export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	created.push(dir);
	return dir;
}

/** Removes every `tempDir` so far (plus `extra` dirs) and the omp sessions under them. Returns what it deleted. */
export async function cleanupTemp(...extra: string[]): Promise<string[]> {
	const dirs = [...temps.splice(0), ...extra];
	const deleted = await removeTestSessions(...dirs);
	for (const d of dirs) {
		if (!existsSync(d)) continue;
		rmSync(d, { recursive: true, force: true });
		deleted.push(d);
	}
	return deleted;
}

/** omp's store dir for sessions started in `cwd`: ~/.omp/agent/sessions/<cwd, home-relative, "/" → "-">. */
function storeDirOf(cwd: string, root: string): string {
	const rel = cwd.startsWith(`${homedir()}/`) ? relative(homedir(), cwd) : cwd.slice(1);
	return join(root, `-${rel.replaceAll("/", "-")}`);
}

/**
 * Deletes the omp sessions started in `cwds` (dirs the test created itself) or below them: each session's
 * `.jsonl`, its artifact dir (subagents, blobs, local) and its `.<file>.lock.os`, then the store dir if empty.
 * Turn-less sessions, which have only a lock file, are covered too. Works after the dirs are removed as well.
 */
export async function removeTestSessions(...cwds: string[]): Promise<string[]> {
	const root = join(homedir(), ".omp", "agent", "sessions");
	// Matching needs the resolved path too (/tmp → /private/tmp); resolve the parent, which usually outlives the dir.
	const resolved = (d: string): string => {
		try {
			return join(realpathSync(dirname(d)), basename(d));
		} catch {
			return d;
		}
	};
	const prefixes = [...new Set(cwds.flatMap((d) => [d, resolved(d)]))];
	const storeDirs = new Set(prefixes.map((p) => storeDirOf(p, root)));
	for (const s of await scanStored(Number.POSITIVE_INFINITY)) {
		if (prefixes.some((p) => s.cwd === p || s.cwd.startsWith(`${p}/`))) storeDirs.add(dirname(s.sessionFile));
	}
	const deleted: string[] = [];
	for (const dir of storeDirs) {
		if (!existsSync(dir)) continue;
		const names = readdirSync(dir);
		// A session's artifact dir can outlive its .jsonl: omp may write a subagent's files while exiting, after the sweep.
		const stems = new Set(
			names.flatMap((n) => /^\.?(.+)\.jsonl(\.lock\.os)?$/.exec(n)?.[1] ?? (/^\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]{36}$/.test(n) ? [n] : [])),
		);
		for (const stem of stems) {
			for (const name of [`${stem}.jsonl`, stem, `.${stem}.jsonl.lock.os`]) {
				if (!names.includes(name)) continue;
				rmSync(join(dir, name), { recursive: true, force: true });
				deleted.push(join(dir, name));
			}
		}
		try {
			rmdirSync(dir);
			deleted.push(dir);
		} catch {
			// not empty: something else lives here, leave it
		}
	}
	return deleted;
}
