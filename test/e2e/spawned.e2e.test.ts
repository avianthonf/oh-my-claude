import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonClient } from "../../src/mcp/daemon-client.ts";
import { type Envelope, type SessionInfo } from "../../src/protocol.ts";
import { cleanupTemp, data, REPO, setupHome, tmuxEnv, teardown, installReaper, tempDir } from "./helpers.ts";

installReaper();

const cleanups: (() => void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) c();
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

/** Starts omp in a detached tmux session under this OMC_HOME and waits until the daemon lists it live. */
async function startSession(home: string, client: DaemonClient, tmuxName: string): Promise<SessionInfo> {
	cleanups.push(() => teardown(home, tmuxName));
	const cwd = tempDir("omc-live-");
	// Collab autostart publishes the session to `omp collab list`; an overlay keeps the user's own config untouched.
	const overlay = join(cwd, "collab.yml");
	writeFileSync(overlay, "collab:\n  autoStart: view\n");
	execFileSync("tmux", [
		"-L", tmuxName, "new-session", "-d", "-s", "live", "-x", "200", "-y", "50",
		`cd ${cwd} && ${tmuxEnv({ OMC_HOME: home })} omp --config=${overlay} -e ${join(REPO, "src", "extension", "index.ts")}`,
	]);
	const live = await poll(
		async () => {
			const list = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" }));
			return list.sessions.find((s) => s.kind === "live" && s.sessionFile);
		},
		120_000,
		"a live session with a session file",
	);
	// The session file appears before the collab host registers; the footer's "collab:" marks the host up.
	await poll(
		async () => (execFileSync("tmux", ["-L", tmuxName, "capture-pane", "-p", "-t", "live:0"], { encoding: "utf8" }).includes("collab:") ? true : undefined),
		120_000,
		"the collab host footer",
	);
	return live;
}

describe.skipIf(!process.env.OMC_E2E)("omp children spawned by the daemon", () => {
	test("link succeeds from a live session (omp collab list runs as omp, not as its embedded Bun)", async () => {
		const { home, client } = await setupHome();
		const live = await startSession(home, client, `omc-e2e-link-${process.pid}`);

		const env: Envelope = await client.call("chatA", "link", { sessionId: live.sessionId, access: "view" });
		expect(env.error ?? "").not.toContain("Script not found");
		expect(env.ok, env.error).toBe(true);
	}, 900_000);

	test("control command still types while a stale composer draft is on screen", async () => {
		const { home, client } = await setupHome();
		const tmuxName = `omc-e2e-ctl-${process.pid}`;
		const live = await startSession(home, client, tmuxName);

		// Leftover composer text (what a ghost suggestion or stale draft leaves behind) must not block typing.
		execFileSync("tmux", ["-L", tmuxName, "send-keys", "-t", "live:0", "stale draft"]);

		const env: Envelope = await client.call("chatA", "control", { sessionId: live.sessionId, action: "command", text: "/help" });
		expect(env.ok, env.error).toBe(true);
	}, 900_000);
});
