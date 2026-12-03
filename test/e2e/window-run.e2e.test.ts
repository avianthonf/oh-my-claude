import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RunView } from "../../src/daemon/run-state.ts";
import { paths, type SessionInfo } from "../../src/protocol.ts";
import { assertMockBound, cleanupTemp, data, installReaper, REPO, setupHome, startDaemon, teardown, tempDir, tmuxEnv } from "./helpers.ts";
import { startMock } from "./mock-model.ts";
import type { DaemonClient } from "../../src/mcp/daemon-client.ts";

installReaper();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	await cleanupTemp();
});

/** Async poll: resolves once `probe` returns a value, or fails at the deadline. */
async function poll<T>(probe: () => Promise<T | undefined>, deadlineMs: number, what: string): Promise<T> {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline) {
		const v = await probe();
		if (v !== undefined) return v;
		await Bun.sleep(2000); // E2E poll: no daemon event covers the extension handshake
	}
	throw new Error(`timed out waiting for ${what}`);
}

function screen(tmuxName: string): string {
	return execFileSync("tmux", ["-L", tmuxName, "capture-pane", "-p", "-t", "live:0"], { encoding: "utf8" });
}

/** Waits for the tmux-hosted omp to draw its composer, then returns the live session id (bound to the mock). */
async function startLive(client: DaemonClient, tmuxName: string, home: string, cwd: string): Promise<string> {
	execFileSync("tmux", [
		"-L", tmuxName, "new-session", "-d", "-s", "live", "-x", "200", "-y", "50",
		`cd ${cwd} && ${tmuxEnv({ OMC_HOME: home, OMC_EXTENSION_ENTRY: join(REPO, "src", "extension", "index.ts") })} omp -e ${join(REPO, "src", "extension", "index.ts")}`,
	]);
	await poll(async () => (screen(tmuxName).includes("╰─") ? true : undefined), 120_000, "omp composer");
	const sid = await poll(
		async () => {
			const list = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" }));
			return list.sessions.find((s) => s.kind === "live")?.sessionId;
		},
		120_000,
		"a live session",
	);
	await assertMockBound(client, "chatA", sid);
	return sid;
}

/** Waits until nothing listens on this home's socket (the daemon has exited). */
async function waitGone(home: string): Promise<void> {
	await poll(
		async () => {
			if (!existsSync(paths(home).socket)) return true;
			try {
				execFileSync("lsof", ["-t", paths(home).socket], { stdio: "ignore" });
				return undefined;
			} catch {
				return true;
			}
		},
		30_000,
		"old daemon to exit",
	);
}

describe.skipIf(!process.env.OMC_E2E)("window-typed turns and daemon restart", () => {
	test("a turn typed in the omp window starts run 2 labelled window", async () => {
		const { home, client } = await setupHome();
		const tmuxName = `omc-e2e-window-${process.pid}`;
		cleanups.push(() => teardown(home, tmuxName));
		const cwd = tempDir("omc-win-");

		const sid = await startLive(client, tmuxName, home, cwd);
		const first = data<{ runId: number }>(
			await client.call("chatA", "send", { sessionId: sid, mode: "prompt", text: "Reply with exactly: CLAUDE-RUN" }),
		);
		expect(first.runId).toBe(1);
		await poll(
			async () => {
				const v = data<RunView>(await client.call("chatA", "status", { sessionId: sid, runId: 1, wait_ms: 5000 }));
				if (v.state === "completed") return v;
				if (v.state === "waiting") throw new Error(`run 1 waiting: ${JSON.stringify(v).slice(-3000)}`);
				return undefined;
			},
			300_000,
			"run 1 completed",
		);

		execFileSync("tmux", ["-L", tmuxName, "send-keys", "-t", "live:0", "Reply with exactly: WINDOW-RUN", "Enter"]);
		const v = await poll(
			async () => {
				const s = data<RunView>(await client.call("chatA", "status", { sessionId: sid, wait_ms: 5000 }));
				return s.runId === 2 && s.state === "completed" ? s : undefined;
			},
			300_000,
			"window run 2 completed",
		);
		expect(v.startedBy).toBe("window");
		expect(v.reply).toContain("WINDOW-RUN");
	}, 900_000);

	test("a daemon restart mid-turn yields a run that completes with the reply", async () => {
		const { home, client } = await setupHome();
		const tmuxName = `omc-e2e-restart-${process.pid}`;
		cleanups.push(() => teardown(home, tmuxName));
		const cwd = tempDir("omc-restart-");
		const mock = startMock();

		const sid = await startLive(client, tmuxName, home, cwd);
		// Scripted: a 20 s bash call keeps the turn running across the restart, then the final reply.
		mock.queue({ tool: "bash", args: { command: "sleep 20" } }, "RESTART-OK");
		// Fire without awaiting: the send long-polls, and the turn must still be running when the daemon dies.
		const pending = client
			.call("chatA", "send", {
				sessionId: sid,
				mode: "prompt",
				text: "Run the bash command `sleep 20` then reply with exactly RESTART-OK",
			})
			.catch(() => undefined);
		await poll(
			async () => {
				const v = data<RunView>(await client.call("chatA", "status", { sessionId: sid, runId: 1 }));
				return v.state === "running" ? v : undefined;
			},
			120_000,
			"run 1 running",
		);

		teardown(home);
		await waitGone(home);
		await pending;
		const client2 = await startDaemon(home);
		const v = await poll(
			async () => {
				try {
					const list = data<{ sessions: SessionInfo[] }>(await client2.call("chatA", "sessions", { action: "list" }));
					const live = list.sessions.find((s) => s.kind === "live");
					if (!live) return undefined;
					const s = data<RunView>(await client2.call("chatA", "status", { sessionId: live.sessionId, wait_ms: 5000 }));
					return s.runId >= 1 && s.state === "completed" && s.reply?.includes("RESTART-OK") ? s : undefined;
				} catch {
					return undefined; // the new daemon is still coming up
				}
			},
			300_000,
			"restarted run completed with RESTART-OK",
		);
		expect(v.runId).toBeGreaterThanOrEqual(1);
	}, 900_000);
});
