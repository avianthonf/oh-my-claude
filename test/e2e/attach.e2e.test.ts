import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Envelope, type SessionInfo } from "../../src/protocol.ts";
import { data, readIfExists, REPO, removeStoredUnder, setupHome, teardown, installReaper } from "./helpers.ts";

installReaper();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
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

function attached(env: Envelope): string[] {
	return env.attachedChats ?? [];
}

describe.skipIf(!process.env.OMC_E2E)("two chats on one live tmux session", () => {
	test("both chats are attached and the session records the attach notice", async () => {
		const { home, client } = await setupHome();
		const tmuxName = `omc-e2e-attach-${process.pid}`;
		cleanups.push(() => teardown(home, tmuxName));
		const cwd = mkdtempSync(join(tmpdir(), "omc-live-"));
		cleanups.push(async () => {
			await removeStoredUnder(cwd);
			rmSync(cwd, { recursive: true, force: true });
		});

		execFileSync("tmux", [
			"-L", tmuxName, "new-session", "-d", "-s", "live", "-x", "200", "-y", "50",
			`cd ${cwd} && OMC_HOME=${home} omp -e ${join(REPO, "src", "extension", "index.ts")}`,
		]);

		const live = await poll(
			async () => {
				const list = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" }));
				return list.sessions.find((s) => s.kind === "live" && s.sessionFile);
			},
			120_000,
			"a live session with a session file",
		);
		const sid = live.sessionId;

		await client.call("chatB", "events", { sessionId: sid, cursor: 0, wait_ms: 1000 });
		const envA = await client.call("chatA", "events", { sessionId: sid, cursor: 0, wait_ms: 1000 });
		const envB = await client.call("chatB", "events", { sessionId: sid, cursor: 0, wait_ms: 1000 });
		expect(attached(envA)).toEqual(expect.arrayContaining(["chatA", "chatB"]));
		expect(attached(envB)).toEqual(expect.arrayContaining(["chatA", "chatB"]));

		// The attach notice is queued with deliverAs "nextTurn", so it is persisted only when a turn runs.
		await client.call("chatA", "send", { sessionId: sid, text: "reply with the word ok" });
		await poll(
			async () => {
				const text = readIfExists(live.sessionFile!) ?? "";
				const hit = text.split("\n").some((l) => l.includes("chats attached") && l.includes("chatA") && l.includes("chatB"));
				return hit ? true : undefined;
			},
			60_000,
			"attach notice naming both chats in session file",
		);
	}, 900_000);
});
