import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DaemonClient } from "../../src/mcp/daemon-client.ts";
import type { RunView } from "../../src/daemon/run-state.ts";
import type { SessionInfo } from "../../src/protocol.ts";
import { cleanupTemp, data, installReaper, readIfExists, setupHome, tempDir, teardown, tmuxEnv } from "./helpers.ts";
import { startMock } from "./mock-model.ts";

installReaper();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
	await cleanupTemp();
});

type View = RunView & { howToAnswer?: string[] };

/** Long-polls status until the run leaves `running`. */
async function settle(client: DaemonClient, sid: string, first: View, deadlineMs = 600_000): Promise<View> {
	let v = first;
	for (const end = Date.now() + deadlineMs; v.state === "running" && Date.now() < end; ) {
		v = data<View>(await client.call("chatA", "status", { sessionId: sid, runId: v.runId, wait_ms: 20_000 }));
	}
	return v;
}

describe.skipIf(!process.env.OMC_E2E)("§3 visibility on omp --resume", () => {
	test("Claude's messages, replies, plan approval, attach/detach and extra-tool actions show on resume", async () => {
		const { home, client } = await setupHome();
		const tmuxName = `omc-e2e-vis-${process.pid}`;
		cleanups.push(() => teardown(home, tmuxName));
		const cwd = tempDir("omc-vis-");

		const sid = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd, plan: true })).sessionId;

		startMock().queue(
			{ tool: "write", args: { path: "local://a-plan.md", content: "1. create a.txt" } },
			{ tool: "bash", args: { command: "propose a" } },
			{ tool: "bash", args: { command: "printf a > a.txt" } },
			"DONE",
		);
		// Message 1 ends in a plan review: a conversation turn, approved with message {approve:true}.
		const planned = await settle(client, sid, data<View>(await client.call("chatA", "message", {
			sessionId: sid, text: "Plan how to create a.txt containing the letter a. Keep the plan to three lines.",
		})));
		expect(planned.state).toBe("waiting");
		expect(planned.howToAnswer?.[0]).toContain("approve:true");
		const built = await settle(client, sid, data<View>(await client.call("chatA", "message", { sessionId: sid, approve: true })));
		expect(built.state).toBe("completed");
		expect(existsSync(join(cwd, "a.txt"))).toBe(true);

		// Message 2: a plain exchange.
		const second = await settle(client, sid, data<View>(await client.call("chatA", "message", { sessionId: sid, text: "Reply with exactly: SECOND-REPLY" })));
		expect(second.reply).toContain("SECOND-REPLY");

		// An extra-tool action, then detach, then close omp.
		const sessionFile = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" })).sessions.find((s) => s.sessionId === sid)?.sessionFile;
		data(await client.call("chatA", "control", { sessionId: sid, action: "thinking", level: "low" }));
		data(await client.call("chatA", "sessions", { action: "detach", sessionId: sid }));
		let persisted = false;
		for (const end = Date.now() + 15_000; !persisted && Date.now() < end; await Bun.sleep(500)) {
			persisted = (readIfExists(sessionFile ?? "") ?? "").includes("Claude (chat chatA) detached");
		}
		expect(persisted).toBe(true);
		data(await client.call("chatA", "sessions", { action: "close", sessionId: sid }));
		await Bun.sleep(3000);

		// Resume in that folder with plain omp and read the whole scrollback.
		execFileSync("tmux", ["-L", tmuxName, "new-session", "-d", "-s", "resume", "-x", "220", "-y", "60", `cd ${cwd} && ${tmuxEnv()} omp --resume ${sid}`]);
		let screen = "";
		for (const end = Date.now() + 90_000; Date.now() < end; await Bun.sleep(2000)) {
			screen = execFileSync("tmux", ["-L", tmuxName, "capture-pane", "-p", "-J", "-S", "-", "-t", "resume"]).toString();
			if (screen.includes("SECOND-REPLY") && screen.includes("ran: control")) break;
		}
		console.log(`resume screen:\n${screen}`);
		expect(screen).toContain("[Claude · chat chatA]");
		expect(screen).toContain("Claude (chat chatA) attached");
		expect(screen).toContain("Claude (chat chatA) approved the plan (keep)");
		expect(screen).toMatch(/→ sent to Claude \(chat chatA\), run \d+/);
		expect(screen).toContain("Claude (chat chatA) ran: control");
		expect(screen).toContain("Claude (chat chatA) detached");
	}, 1_200_000);
});
