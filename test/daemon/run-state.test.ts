import { describe, expect, test } from "bun:test";
import { initialFacts, type RunFacts, type RunSignal, SETTLE_MS, STALE_MS, step, type SubagentObs, view } from "../../src/daemon/run-state.ts";

/** Applies signals at the given times and returns the facts. */
function run(...steps: [number, RunSignal][]): RunFacts {
	return steps.reduce((f, [at, s]) => step(f, s, at), initialFacts(0));
}

const sub = (agentId: string, o: Partial<SubagentObs> = {}): SubagentObs => ({ agentId, exited: false, terminal: false, grewAt: 0, ...o });

describe("run state", () => {
	test("a message starts run 1 in running before omp reports anything", () => {
		const f = run([100, { t: "message", mode: "prompt" }]);
		expect(view(f, 100_000)).toMatchObject({ runId: 1, state: "running" });
	});

	test("main agent done, no subagents: running during the settle window, then completed with the reply", () => {
		const f = run(
			[0, { t: "message", mode: "prompt" }],
			[10, { t: "busy", busy: true }],
			[500, { t: "agent_end", text: "the answer", stopReason: "stop" }],
			[500, { t: "busy", busy: false }],
		);
		expect(view(f, 500 + SETTLE_MS - 1).state).toBe("running");
		expect(view(f, 500 + SETTLE_MS)).toMatchObject({ state: "completed", runId: 1, reply: "the answer" });
	});

	test("a live subagent holds running after the main agent is idle", () => {
		const f = run(
			[0, { t: "message", mode: "prompt" }],
			[10, { t: "busy", busy: true }],
			[20, { t: "subagents", subagents: [sub("Sleeper", { grewAt: 20 })] }],
			[30, { t: "busy", busy: false }],
		);
		expect(view(f, 60_000)).toMatchObject({ state: "running", liveSubagents: 1 });
		const done = step(f, { t: "subagents", subagents: [sub("Sleeper", { exited: true, terminal: true, stopReason: "stop", grewAt: 60_000 })] }, 60_000);
		expect(view(done, 60_000 + SETTLE_MS)).toMatchObject({ state: "completed", liveSubagents: 0, subagentNote: ["Sleeper: done"] });
	});

	test("a parked subagent (finished turn, no session_exit) does not hold the run", () => {
		const f = run(
			[0, { t: "message", mode: "prompt" }],
			[10, { t: "busy", busy: true }],
			[20, { t: "subagents", subagents: [sub("Parked", { terminal: true, stopReason: "stop", grewAt: 20 })] }],
			[30, { t: "agent_end", text: "ok" }],
			[30, { t: "busy", busy: false }],
		);
		expect(view(f, 30 + SETTLE_MS)).toMatchObject({ state: "completed", subagentNote: ["Parked: parked"] });
	});

	test("late subagent results reopen running, then complete again with the new reply", () => {
		let f = run(
			[0, { t: "message", mode: "prompt" }],
			[10, { t: "busy", busy: true }],
			[20, { t: "agent_end", text: "first" }],
			[20, { t: "busy", busy: false }],
		);
		expect(view(f, 5_000)).toMatchObject({ state: "completed", reply: "first" });
		f = step(f, { t: "busy", busy: true }, 6_000);
		expect(view(f, 6_000)).toMatchObject({ state: "running", runId: 1 });
		f = step(step(f, { t: "agent_end", text: "second" }, 7_000), { t: "busy", busy: false }, 7_000);
		expect(view(f, 7_000 + SETTLE_MS)).toMatchObject({ state: "completed", runId: 1, reply: "second" });
	});

	test("activity during the settle window restarts it", () => {
		let f = run([0, { t: "message", mode: "prompt" }], [10, { t: "busy", busy: true }], [20, { t: "busy", busy: false }]);
		f = step(f, { t: "activity" }, 1_500);
		expect(view(f, 20 + SETTLE_MS).state).toBe("running");
		expect(view(f, 1_500 + SETTLE_MS).state).toBe("completed");
	});

	test("a new message after completed starts a new run whose reply is not the old one", () => {
		let f = run([0, { t: "message", mode: "prompt" }], [10, { t: "busy", busy: true }], [20, { t: "agent_end", text: "old" }], [20, { t: "busy", busy: false }]);
		f = step(f, { t: "message", mode: "prompt" }, 10_000);
		expect(view(f, 10_000)).toMatchObject({ runId: 2, state: "running" });
		expect(view(f, 10_000).reply).toBeUndefined();
		// No turn started yet: never completes on the old reply.
		expect(view(f, 30_000).state).toBe("running");
	});

	test("steer and follow_up while running join the current run", () => {
		let f = run([0, { t: "message", mode: "prompt" }], [10, { t: "busy", busy: true }]);
		f = step(f, { t: "message", mode: "steer" }, 50);
		f = step(f, { t: "message", mode: "follow_up" }, 60);
		expect(view(f, 60).runId).toBe(1);
	});

	test("waiting while a subagent runs carries the live count; answering returns to running", () => {
		let f = run(
			[0, { t: "message", mode: "prompt" }],
			[10, { t: "busy", busy: true }],
			[20, { t: "subagents", subagents: [sub("A", { grewAt: 20 })] }],
			[30, { t: "pending", pending: [{ requestId: "r1" }] }],
		);
		expect(view(f, 40)).toMatchObject({ state: "waiting", liveSubagents: 1, pending: [{ requestId: "r1" }] });
		f = step(f, { t: "pending", pending: [] }, 50);
		expect(view(f, 50).state).toBe("running");
	});

	test("failed beats waiting; a provider failure recovers on the next message", () => {
		let f = run(
			[0, { t: "message", mode: "prompt" }],
			[10, { t: "busy", busy: true }],
			[20, { t: "pending", pending: [{ requestId: "r1" }] }],
			[30, { t: "agent_end", stopReason: "error", errorMessage: "529 overloaded" }],
			[30, { t: "busy", busy: false }],
		);
		expect(view(f, 40)).toMatchObject({ state: "failed", failure: { kind: "provider", message: "529 overloaded" } });
		f = step(step(f, { t: "pending", pending: [] }, 45), { t: "message", mode: "prompt" }, 50);
		expect(view(f, 50)).toMatchObject({ state: "running", runId: 2 });
		expect(view(f, 50).failure).toBeUndefined();
	});

	test("retries exhausted is failed", () => {
		const f = run([0, { t: "message", mode: "prompt" }], [10, { t: "retry_failed", message: "network down" }]);
		expect(view(f, 20)).toMatchObject({ state: "failed", failure: { kind: "provider" } });
	});

	test("a process failure refuses new messages", () => {
		const f = run([0, { t: "message", mode: "prompt" }], [10, { t: "process_gone", message: "omp exited" }]);
		expect(view(f, 20)).toMatchObject({ state: "failed", failure: { kind: "process", message: "omp exited" } });
		expect(() => step(f, { t: "message", mode: "prompt" }, 30)).toThrow("omp exited");
	});

	test("no activity for STALE_MS while running flags stale, not failed", () => {
		const f = run([0, { t: "message", mode: "prompt" }], [10, { t: "busy", busy: true }]);
		expect(view(f, 10 + STALE_MS)).toMatchObject({ state: "running", stale: true });
		expect(view(f, 10 + STALE_MS - 1).stale).toBeUndefined();
	});
});
