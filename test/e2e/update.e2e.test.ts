import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../../src/daemon/exec.ts";
import { resolveOmp } from "../../src/daemon/omp.ts";
import { PtyChild } from "../../src/daemon/pty.ts";
import { DaemonClient } from "../../src/mcp/daemon-client.ts";
import { paths } from "../../src/protocol.ts";
import { REPO, data, readIfExists, teardown, installReaper, trackHome, trackPid, cleanupTemp, tempDir, mockEnv } from "./helpers.ts";
import { startMock } from "./mock-model.ts";

installReaper();

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	await cleanupTemp();
});

interface AuditLine {
	op?: string;
	restore?: string[];
	sessionId?: string;
	as?: string;
}

/** Waits for an audit record; the daemon swap has no client-visible event while no daemon is up. */
async function waitAudit(home: string, pred: (a: AuditLine) => boolean, ms: number): Promise<AuditLine> {
	const deadline = Date.now() + ms;
	for (;;) {
		const hit = (readIfExists(paths(home).audit) ?? "")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as AuditLine)
			.find(pred);
		if (hit) return hit;
		if (Date.now() >= deadline) throw new Error("timed out waiting for audit record\n" + (readIfExists(paths(home).audit) ?? "(no audit)"));
		await Bun.sleep(250);
	}
}

describe.skipIf(!process.env.OMC_E2E)("plugin update", () => {
	test("a busy spawned session survives a daemon update: drained after its turn, restored and reattached", async () => {
		// An "installed plugin" we can update in place: a copy of src with the repo's dependencies.
		const plugin = tempDir("omc-plugin-");
		cpSync(join(REPO, "src"), join(plugin, "src"), { recursive: true });
		cpSync(join(REPO, "package.json"), join(plugin, "package.json"));
		symlinkSync(join(REPO, "node_modules"), join(plugin, "node_modules"));

		// Before the daemon spawns: its omp children inherit PI_CODING_AGENT_DIR from this process.
		startMock();
		const home = mkdtempSync(join(tmpdir(), "omc-e2e-"));
		trackHome(home);
		cleanups.push(() => teardown(home));
		const daemon = spawn(process.execPath, [join(plugin, "src", "daemon", "main.ts")], {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, OMC_HOME: home },
		});
		trackPid(daemon.pid);
		daemon.unref();
		while (!existsSync(paths(home).secrets)) await Bun.sleep(100);
		const client = new DaemonClient(home);

		const cwd = tempDir("omc-cwd-");
		startMock().queue({ tool: "bash", args: { command: "sleep 25 && echo slept > slept.txt" } }, "done");
		const sid = data<{ sessionId: string }>(
			await client.call("chatA", "sessions", { action: "open", cwd }),
		).sessionId;
		data(
			await client.call("chatA", "send", {
				sessionId: sid,
				text: "Run the bash command `sleep 25 && echo slept > slept.txt`, then reply with exactly: done",
			}),
		);
		await waitAudit(home, (a) => a.op === "ext_hello", 10_000);
		const busyDeadline = Date.now() + 60_000;
		while (!JSON.stringify(await client.call("chatA", "sessions", { action: "list" })).includes('"busy":true')) {
			if (Date.now() > busyDeadline) throw new Error("session never became busy");
			await Bun.sleep(500);
		}

		// Update the installed code, then start an omp that loads it: its hello announces the new hash.
		appendFileSync(join(plugin, "src", "version.ts"), "\n// update marker\n");
		const omp = resolveOmp();
		if (!omp) throw new Error("omp not on PATH");
		const updater = new PtyChild([omp, "--no-extensions", "-e", join(plugin, "src", "extension", "index.ts")], {
			cwd,
			env: { ...childEnv(), ...mockEnv(), OMC_HOME: home, NODE_ENV: "test", OMC_EXTENSION_ENTRY: join(plugin, "src", "extension", "index.ts") },
		});
		cleanups.push(() => updater.stop());
		await waitAudit(home, (a) => a.op === "drain_start", 60_000);

		// Draining: new spawns are refused while the busy turn finishes.
		const refused = await client.call("chatA", "sessions", { action: "open", cwd });
		expect(refused.error).toBe("daemon updating to new oh-my-claude code, retry in a moment");

		const exit = await waitAudit(home, (a) => a.op === "drain_exit", 180_000);
		expect(exit.restore).toEqual([sid]);
		// The turn was allowed to finish before the restart.
		expect(readFileSync(join(cwd, "slept.txt"), "utf8")).toContain("slept");

		// The updater's extension respawns the daemon from the updated plugin, which restores the session.
		const restored = await waitAudit(home, (a) => a.op === "restored" && a.sessionId === sid, 120_000);
		const after = new DaemonClient(home);
		const list = await after.call("chatA", "sessions", { action: "list" });
		expect(JSON.stringify(list.data)).toContain(String(restored.as));
		const ev = await after.call("chatA", "events", { sessionId: restored.as, cursor: 0 });
		expect(ev.ok).toBe(true);
		expect(ev.attachedChats).toContain("chatA");
	}, 600_000);
});
