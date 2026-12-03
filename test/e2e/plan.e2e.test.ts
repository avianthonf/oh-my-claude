import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupTemp, data, readIfExists, setupHome, teardown, installReaper, tempDir } from "./helpers.ts";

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
});
