import { afterEach, describe, expect, test } from "bun:test";
import type { DaemonClient } from "../../src/mcp/daemon-client.ts";
import { cleanupTemp, data, installReaper, setupHome, teardown, tempDir } from "./helpers.ts";

installReaper();

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	await cleanupTemp();
});

function tempCwd(prefix = "omc-cwd-"): string {
	return tempDir(prefix);
}

async function openSpawned(client: DaemonClient, cwd: string): Promise<string> {
	return data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd })).sessionId;
}

describe.skipIf(!process.env.OMC_E2E)("A3: model switch", () => {
	test("model switch takes effect", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const sid = await openSpawned(client, tempCwd());
		data(await client.call("chatA", "control", { sessionId: sid, action: "model", provider: "anthropic", modelId: "claude-haiku-5-5" }));
		const state = data<{ model?: { provider?: string; id?: string } }>(await client.call("chatA", "rpc_raw", { sessionId: sid, frame: { type: "get_state" } }));
		expect(state.model?.provider).toBe("anthropic");
		expect(state.model?.id).toBe("claude-haiku-5-5");
	}, 300_000);
});
