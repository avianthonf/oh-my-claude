import { afterEach, describe, expect, test } from "bun:test";
import { cleanupTemp, data, setupHome, teardown, waitUi, installReaper, tempDir } from "./helpers.ts";
import { startMock } from "./mock-model.ts";

installReaper();

const cleanups: (() => void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) c();
	await cleanupTemp();
});

describe.skipIf(!process.env.OMC_E2E)("extension reconnect after an omp restart", () => {
	test("plan keep restarts omp; the extension reconnects and planReview is supported again", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = tempDir("omc-cwd-");

		const opened = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd, plan: true }));
		const sid = opened.sessionId;
		startMock().queue(
			{ tool: "write", args: { path: "local://keep-plan.md", content: "1. write keep.txt" } },
			{ tool: "bash", args: { command: "propose keep" } },
			"KEPT",
		);
		data(await client.call("chatA", "send", { sessionId: sid, text: "create keep.txt containing kept" }));

		const review = await waitUi(client, "chatA", sid, (p) => p.kind === "plan_review");
		// Approval with 'keep' is the path that restarts the omp process (new pid, same PTY).
		data(await client.call("chatA", "answer", { sessionId: sid, requestId: review.requestId, value: "keep" }));

		// Poll until the daemon reports the extension connected again with planReview native.
		const deadline = Date.now() + 120_000;
		let planReview: unknown;
		while (Date.now() < deadline) {
			const env = await client.call("chatA", "events", { sessionId: sid, cursor: 0, wait_ms: 1000 });
			planReview = env.capabilities?.planReview;
			if (env.ok && planReview === "native") break;
		}
		expect(planReview).toBe("native");
	}, 300_000);
});
