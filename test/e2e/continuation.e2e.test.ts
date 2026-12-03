import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../../src/protocol.ts";
import { data, installReaper, removeStoredUnder, setupHome, teardown, waitUi } from "./helpers.ts";

installReaper();

const cleanups: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
});

interface StatusView {
	sessionId: string;
	runId: number;
	state: string;
	reply?: string;
	continuedIn?: string;
	note?: string;
}

describe.skipIf(!process.env.OMC_E2E)("session continuation", () => {
	test("plan execute with fresh context continues under a new id; the old id still answers status", async () => {
		const { home, client } = await setupHome();
		const cwd = mkdtempSync(join(tmpdir(), "omc-cwd-"));
		cleanups.push(() => teardown(home), () => removeStoredUnder(cwd));

		const oldId = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd, plan: true })).sessionId;
		const sent = data<{ runId: number }>(await client.call("chatA", "send", { sessionId: oldId, text: "create hello.txt containing hi, then reply DONE" }));
		const review = await waitUi(client, "chatA", oldId, (p) => p.kind === "plan_review");
		data(await client.call("chatA", "answer", { sessionId: oldId, requestId: review.requestId, value: "execute" }));

		let v: StatusView | undefined;
		const deadline = Date.now() + 600_000;
		for (;;) {
			v = data<StatusView>(await client.call("chatA", "status", { sessionId: oldId, runId: sent.runId, wait_ms: 30_000 }));
			if (v.state === "completed" && v.continuedIn) break;
			if (v.state === "failed") throw new Error(`run failed: ${JSON.stringify(v)}`);
			if (Date.now() >= deadline) throw new Error(`timed out: ${JSON.stringify(v)}`);
		}
		expect(v.continuedIn).not.toBe(oldId);
		expect(v.sessionId).toBe(v.continuedIn as string);
		expect((v.reply ?? "").length).toBeGreaterThan(0);

		const audit = readFileSync(paths(home).audit, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
		const trigger = audit.filter((e) => e.op === "session_continued" || (e.op === "ext_hello" && e.rebound === true));
		console.log("continuation audit:", JSON.stringify(trigger), "status:", JSON.stringify(v));
		expect(trigger.some((e) => e.op === "session_continued" && e.from === oldId)).toBe(true);
	}, 900_000);
});
