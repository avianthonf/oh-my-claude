import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, data, readIfExists, setupHome, teardown, waitUi, installReaper, tempDir } from "./helpers.ts";

installReaper();

const cleanups: (() => void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) c();
	await cleanupTemp();
});

describe.skipIf(!process.env.OMC_E2E)("plan flow on a daemon-spawned session", () => {
	test("open's plan flag wins over omp's plan.defaultOnStartup, both ways", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		// Whatever the user's omp config starts in, open must leave the session in the mode it was asked for.
		const planActive = async (plan: boolean): Promise<boolean> => {
			const cwd = tempDir("omc-cwd-");
			const sid = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd, plan })).sessionId;
			const modes = data<unknown>(await client.call("chatA", "rpc_raw", { sessionId: sid, frame: { type: "x_mode_get" } }));
			await client.call("chatA", "sessions", { action: "close", sessionId: sid });
			return JSON.stringify(modes).includes('"plan":{"status":"active"');
		};
		expect(await planActive(false)).toBe(false);
		expect(await planActive(true)).toBe(true);
	}, 300_000);

	test("open without a plan flag leaves the mode omp's config chose", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const config = readIfExists(join(process.env.HOME ?? "", ".omp/agent/config.yml")) ?? "";
		const configured = /^\s*defaultOnStartup:\s*true\b/m.test(config.split(/^plan:/m)[1]?.split(/^\S/m)[0] ?? "");
		const sid = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd: tempDir("omc-cwd-") })).sessionId;
		const modes = data<unknown>(await client.call("chatA", "rpc_raw", { sessionId: sid, frame: { type: "x_mode_get" } }));
		await client.call("chatA", "sessions", { action: "close", sessionId: sid });
		expect(JSON.stringify(modes).includes('"plan":{"status":"active"')).toBe(configured);
	}, 300_000);

	test("refine with feedback, then execute, produces both files", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = tempDir("omc-cwd-");

		const opened = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd, plan: true }));
		const sid = opened.sessionId;
		data(await client.call("chatA", "send", { sessionId: sid, text: "create hello.txt containing hi" }));

		const first = await waitUi(client, "chatA", sid, (p) => p.kind === "plan_review");
		data(
			await client.call("chatA", "answer", {
				sessionId: sid,
				requestId: first.requestId,
				value: { choice: "refine", feedback: "also add bye.txt containing bye" },
			}),
		);

		const second = await waitUi(
			client,
			"chatA",
			sid,
			(p) => p.kind === "plan_review" && p.requestId !== first.requestId && (p.planContent ?? "").includes("bye"),
		);
		data(await client.call("chatA", "answer", { sessionId: sid, requestId: second.requestId, value: "execute" }));

		// Filesystem effects have no daemon event; poll the files directly.
		const hello = join(cwd, "hello.txt");
		const bye = join(cwd, "bye.txt");
		const deadline = Date.now() + 600_000;
		while (!(readIfExists(hello) && readIfExists(bye))) {
			if (Date.now() >= deadline) throw new Error("timed out waiting for hello.txt and bye.txt");
			await Bun.sleep(2000);
		}
		expect(readFileSync(hello, "utf8")).toContain("hi");
		expect(readFileSync(bye, "utf8")).toContain("bye");
	}, 900_000);
});
