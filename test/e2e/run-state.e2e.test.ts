import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { scanSubagents } from "../../src/daemon/subagents.ts";
import type { RunView, SubagentObs } from "../../src/daemon/run-state.ts";
import type { SessionInfo } from "../../src/protocol.ts";
import { cleanupTemp, data, installReaper, readIfExists, setupHome, tempDir, teardown } from "./helpers.ts";
import { startMock, type MockRequest } from "./mock-model.ts";

installReaper();

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	await cleanupTemp();
});

/** Main agent: launches one background task on "Use the task tool", then reports; subagent: sleeps, then replies. */
function runStateScript(req: MockRequest): string | { tool: string; args: Record<string, unknown> } | "skip" {
	if (req.side) return "skip";
	const results = req.messages.filter((m) => m.role === "tool").length;
	const all = JSON.stringify(req.messages);
	const subagent = all.includes("Run the bash command `sleep 25`") && !all.includes("Use the task tool");
	if (subagent) return results === 0 ? { tool: "bash", args: { command: "sleep 25" } } : "slept-ok";
	if (req.lastUser.includes("Use the task tool")) {
		return results === 0
			? { tool: "task", args: { i: "Starting sleeper", context: "Background task", tasks: [{ task: "Run the bash command `sleep 25`, then reply with exactly: slept-ok", solutionSpace: "one bash call", name: "Sleeper" }] } }
			: "started";
	}
	const m = /Reply with exactly:\s*(.+)$/s.exec(req.lastUser);
	if (m) return m[1]?.trim() ?? "ok";
	return all.includes("slept-ok") ? "FINAL-slept-ok" : "ok";
}

describe.skipIf(!process.env.OMC_E2E)("§4.2 run state", () => {
	test("running while a background subagent works, completed only after it and the main agent are done; runs are distinct", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		startMock().respond(runStateScript);
		const cwd = tempDir("omc-run-");
		const sid = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd })).sessionId;
		const sessionFile = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" })).sessions.find(
			(s) => s.sessionId === sid,
		)?.sessionFile;

		const sent = data<{ runId: number }>(
			await client.call("chatA", "send", {
				sessionId: sid,
				mode: "prompt",
				text:
					"Use the task tool to start exactly one background subagent with this assignment: " +
					"'Run the bash command `sleep 25`, then reply with exactly: slept-ok'. " +
					"Do not wait for it: reply 'started' right after launching it. " +
					"When its result reaches you later, reply with exactly: FINAL-<its reply>.",
			}),
		);
		expect(sent.runId).toBe(1);

		// Poll the state next to the subagent transcripts: never completed while a subagent is mid-turn.
		const memo = new Map();
		let sawRunningWithSubagent = false;
		let done: RunView | undefined;
		let subsAtCompletion: SubagentObs[] = [];
		for (const end = Date.now() + 300_000; !done && Date.now() < end; await Bun.sleep(500)) {
			const subs = scanSubagents(sessionFile, memo, Date.now());
			const v = data<RunView>(await client.call("chatA", "status", { sessionId: sid, runId: sent.runId }));
			expect(v.state === "failed" ? JSON.stringify(v.failure) : v.state).not.toBe("failed");
			if (v.state === "running" && v.liveSubagents > 0) sawRunningWithSubagent = true;
			if (v.state === "completed") {
				for (const s of subs) expect(s.exited || s.terminal).toBe(true);
				done = v;
				subsAtCompletion = subs;
			}
		}
		if (!done) throw new Error("run 1 never completed");
		console.log("run 1:", JSON.stringify(done), "subagents:", JSON.stringify(subsAtCompletion));
		expect(sawRunningWithSubagent).toBe(true);
		expect(done.runId).toBe(1);
		expect(done.reply).toContain("FINAL-slept-ok");
		expect(done.subagentNote?.length).toBe(1);
		// Parked: the subagent finished its turn but its process has not exited (no session_exit) and still the run completed.
		const parked = subsAtCompletion.filter((s) => !s.exited && s.terminal).length;
		// omp keeps a finished task subagent parked (no session_exit) for minutes; it must not hold the run.
		expect(parked).toBe(1);

		// Run identity: a new message starts run 2 at once; asking about run 1 never returns run 2's reply or vice versa.
		const second = data<{ runId: number }>(await client.call("chatA", "send", { sessionId: sid, mode: "prompt", text: "Reply with exactly: SECOND-RUN" }));
		expect(second.runId).toBe(2);
		const old = data<RunView & { note?: string }>(await client.call("chatA", "status", { sessionId: sid, runId: 1 }));
		expect(old.reply).toBeUndefined();
		expect(old.note).toContain("superseded");
		const immediate = data<RunView>(await client.call("chatA", "status", { sessionId: sid, runId: 2 }));
		expect(immediate.state).toBe("running");
		let v2: RunView | undefined;
		for (const end = Date.now() + 180_000; Date.now() < end; ) {
			v2 = data<RunView>(await client.call("chatA", "status", { sessionId: sid, runId: 2, wait_ms: 20_000 }));
			if (v2.state !== "running") break;
		}
		expect(v2?.state).toBe("completed");
		expect(v2?.reply).toContain("SECOND-RUN");
		expect(v2?.reply).not.toContain("FINAL");

		// §4.1 message: one call sends and waits; a quick reply comes back inline as run 3.
		const m = data<RunView & { next?: string }>(await client.call("chatA", "message", { sessionId: sid, text: "Reply with exactly: THIRD-RUN" }));
		expect(m.runId).toBe(3);
		if (m.state === "running") expect(m.next).toContain("status");
		else expect(m.reply).toContain("THIRD-RUN");

		// The transition log is in the audit file.
		const log = (readIfExists(join(home, "audit.jsonl")) ?? "").split("\n").filter((l) => l.includes('"op":"run_state"') && l.includes(sid));
		console.log("transitions:\n" + log.join("\n"));
		expect(log.some((l) => l.includes('"state":"completed"') && l.includes('"runId":2'))).toBe(true);
	}, 600_000);
});
