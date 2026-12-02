import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonClient } from "../../src/mcp/daemon-client.ts";
import type { SessionInfo } from "../../src/protocol.ts";
import { data, installReaper, readIfExists, REPO, removeStoredUnder, setupHome, teardown } from "./helpers.ts";

installReaper();

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function tempCwd(prefix = "omc-cwd-"): string {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	cleanups.push(() => removeStoredUnder(cwd));
	return cwd;
}

/** Polls `probe` every second until it returns a value. */
async function until<T>(probe: () => Promise<T | undefined>, ms: number, what: string): Promise<T> {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(1000)) {
		const v = await probe();
		if (v !== undefined) return v;
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function busy(client: DaemonClient, sid: string): Promise<boolean | null | undefined> {
	const list = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" }));
	return list.sessions.find((s) => s.sessionId === sid)?.busy;
}

async function openSpawned(client: DaemonClient, cwd: string): Promise<string> {
	return data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd, plan: false })).sessionId;
}

describe.skipIf(!process.env.OMC_E2E)("A3: abort, model switch, subagents, takeover", () => {
	test("abort stops a running turn", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = tempCwd();
		const sid = await openSpawned(client, cwd);
		data(await client.call("chatA", "send", { sessionId: sid, text: "Run the bash command `sleep 60 && echo late > late.txt`, then reply done." }));
		await until(async () => ((await busy(client, sid)) === true ? true : undefined), 60_000, "busy turn");
		await Bun.sleep(8000); // let the sleep start
		data(await client.call("chatA", "control", { sessionId: sid, action: "abort" }));
		await until(async () => ((await busy(client, sid)) === false ? true : undefined), 20_000, "idle after abort");
		await Bun.sleep(60_000);
		expect(readIfExists(join(cwd, "late.txt"))).toBeUndefined();
	}, 300_000);

	test("model switch takes effect", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const sid = await openSpawned(client, tempCwd());
		data(await client.call("chatA", "control", { sessionId: sid, action: "model", provider: "anthropic", modelId: "claude-haiku-5-5" }));
		const state = data<{ model?: { provider?: string; id?: string } }>(await client.call("chatA", "rpc_raw", { sessionId: sid, frame: { type: "get_state" } }));
		expect(state.model?.provider).toBe("anthropic");
		expect(state.model?.id).toBe("claude-haiku-5-5");
	}, 300_000);

	test("subagents: list, read, and a viaAgent message the subagent really receives", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = tempCwd();
		const sid = await openSpawned(client, cwd);
		data(
			await client.call("chatA", "send", {
				sessionId: sid,
				text:
					"Use the task tool to start exactly one background subagent with this assignment: " +
					"'Run the bash command `sleep 45`. Then follow any message you received from your parent while sleeping; if none, reply nothing-received.' " +
					"Do not wait for it; reply 'started' right after launching it.",
			}),
		);
		const agent = await until(
			async () => {
				const list = data<{ agentId: string }[] | { agents?: { agentId: string }[] }>(
					await client.call("chatA", "agents", { sessionId: sid, action: "list" }),
				);
				const items = Array.isArray(list) ? list : (list.agents ?? []);
				return items[0];
			},
			180_000,
			"a subagent transcript",
		);
		const read = data<unknown>(await client.call("chatA", "agents", { sessionId: sid, action: "read", agentId: agent.agentId }));
		expect(JSON.stringify(read)).toContain("sleep 45");

		const msg = data<{ reach: string; delivered: boolean }>(
			await client.call("chatA", "agents", {
				sessionId: sid,
				action: "message",
				agentId: agent.agentId,
				text: "After your sleep, create the file pineapple.txt containing PINEAPPLE.",
			}),
		);
		expect(msg.reach).toBe("viaAgent");
		await until(async () => (readIfExists(join(cwd, "pineapple.txt"))?.includes("PINEAPPLE") ? true : undefined), 240_000, "pineapple.txt from the subagent");
		const caps = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" })).sessions.find((s) => s.sessionId === sid)
			?.capabilities;
		expect(caps?.subagents).toBe("viaAgent");
	}, 600_000);

	test("takeover moves an idle live tmux session into a daemon PTY", async () => {
		const { home, client } = await setupHome();
		const tmuxName = `omc-e2e-a3-${process.pid}`;
		cleanups.push(() => teardown(home, tmuxName));
		const cwd = tempCwd("omc-live-");
		writeFileSync(join(cwd, "noop.yml"), "{}\n");
		execFileSync("tmux", [
			"-L", tmuxName, "new-session", "-d", "-s", "live", "-x", "200", "-y", "50",
			`cd ${cwd} && OMC_HOME=${home} omp -e ${join(REPO, "src", "extension", "index.ts")}`,
		]);
		const live = await until(
			async () =>
				data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" })).sessions.find(
					(s) => s.kind === "live" && s.sessionFile,
				),
			120_000,
			"live session",
		);
		// A turn-less omp session has no file to restore from: takeover refuses and leaves the window running.
		const early = await client.call("chatA", "sessions", { action: "takeover", sessionId: live.sessionId });
		expect(early.ok).toBe(false);
		expect(String(early.error)).toContain("no saved turns");
		// Af's omp config may start in plan mode, where a one-word prompt ends in a clarifying Ask and the session stays busy.
		data(await client.call("chatA", "rpc_raw", { sessionId: live.sessionId, frame: { type: "x_mode_set", mode: "plan", action: "exit" } }));
		data(await client.call("chatA", "send", { sessionId: live.sessionId, text: "Reply with the single word ok." }));
		await until(
			async () => {
				const s = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" })).sessions.find((x) => x.sessionId === live.sessionId);
				return s?.busy === false && existsSync(String(s.sessionFile)) ? s : undefined;
			},
			180_000,
			"first turn saved",
		);
		const taken = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "takeover", sessionId: live.sessionId }));
		expect(taken.sessionId).toBe(live.sessionId);
		const after = data<{ sessions: SessionInfo[] }>(await client.call("chatA", "sessions", { action: "list" })).sessions.find(
			(s) => s.sessionId === taken.sessionId,
		);
		expect(after?.kind).toBe("spawned");
		expect(after?.attachedChats).toContain("chatA");
		// The old window's omp exited (x_shutdown), so the session has exactly one owner.
		// When omp was the window's only process, the tmux server exits with it and list-panes fails: also "no omp".
		let panes = "";
		try {
			panes = execFileSync("tmux", ["-L", tmuxName, "list-panes", "-a", "-F", "#{pane_dead} #{pane_current_command}"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		} catch {}
		expect(panes === "" || !panes.includes("omp")).toBe(true);
	}, 300_000);
});
