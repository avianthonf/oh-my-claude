import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../../src/daemon/exec.ts";
import { resolveOmp } from "../../src/daemon/omp.ts";
import { PtyChild } from "../../src/daemon/pty.ts";
import { paths } from "../../src/protocol.ts";
import { data, readIfExists, removeStoredUnder, setupHome, teardown, installReaper } from "./helpers.ts";

installReaper();

const EXTENSION = join(import.meta.dir, "..", "..", "src", "extension", "index.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

interface AuditLine {
	op?: string;
	pid?: number;
	sessionId?: string;
	sessionFile?: string;
}

const auditOf = (home: string): AuditLine[] =>
	(readIfExists(paths(home).audit) ?? "")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as AuditLine);

describe.skipIf(!process.env.OMC_E2E)("extension binding", () => {
	test("a second omp claiming a bound session id is rejected; the original stays bound", async () => {
		const { home, client } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = mkdtempSync(join(tmpdir(), "omc-cwd-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		cleanups.push(async () => void (await removeStoredUnder(cwd)));

		const sid = data<{ sessionId: string }>(await client.call("chatA", "sessions", { action: "open", cwd })).sessionId;
		const first = auditOf(home).find((a) => a.op === "ext_hello" && a.sessionId === sid);
		expect(first?.pid).toBeGreaterThan(0);

		// omp persists a session only after its first message; --resume needs it on disk.
		data(await client.call("chatA", "send", { sessionId: sid, text: "Reply with the single word ok." }));
		const stored = Date.now() + 120_000;
		while (Date.now() < stored && !(readIfExists(String(first?.sessionFile ?? "")) ?? "").includes('"role":"assistant"')) await Bun.sleep(500);

		// A second, independent omp resuming the same session id, connected to the same daemon.
		const omp = resolveOmp();
		if (!omp) throw new Error("omp not on PATH");
		const intruder = new PtyChild([omp, "-e", EXTENSION, "--resume", sid], { cwd, env: { ...childEnv(), OMC_HOME: home } });
		cleanups.push(() => intruder.stop());

		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline && !auditOf(home).some((a) => a.pid === intruder.pid && /^ext_/.test(a.op ?? ""))) {
			// Polling the audit file: the rejection has no client-visible event to await.
			await Bun.sleep(250);
		}
		const lines = auditOf(home);
		expect(lines.some((a) => a.op === "ext_rejected" && a.pid === intruder.pid)).toBe(true);
		expect(lines.some((a) => a.op === "ext_hello" && a.pid === intruder.pid)).toBe(false);

		const env = await client.call("chatA", "sessions", { action: "list" });
		expect(JSON.stringify(env.data)).toContain(`"pid":${first?.pid}`);
		const ev = await client.call("chatA", "events", { sessionId: sid, cursor: 0 });
		expect(ev.capabilities?.planReview).toBe("native");
	}, 180_000);

	test("two copies of the extension in one omp process connect once", async () => {
		const { home } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = mkdtempSync(join(tmpdir(), "omc-cwd-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		cleanups.push(async () => void (await removeStoredUnder(cwd)));
		// A copy at another path is a separate module instance, as with the daemon's `-e` plus the installed plugin.
		const copy = mkdtempSync(join(tmpdir(), "omc-extcopy-"));
		cleanups.push(() => rmSync(copy, { recursive: true, force: true }));
		cpSync(join(import.meta.dir, "..", "..", "src"), join(copy, "src"), { recursive: true });

		const omp = resolveOmp();
		if (!omp) throw new Error("omp not on PATH");
		// --no-extensions keeps the user's installed plugin out, so exactly these two copies load. NODE_ENV=test skips the launcher write.
		const child = new PtyChild([omp, "--no-extensions", "-e", EXTENSION, "-e", join(copy, "src", "extension", "index.ts")], {
			cwd,
			env: { ...childEnv(), OMC_HOME: home, NODE_ENV: "test" },
		});
		cleanups.push(() => child.stop());

		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline && !auditOf(home).some((a) => a.pid === child.pid && a.op === "ext_hello")) {
			// Polling the audit file: the hello has no client-visible event to await.
			await Bun.sleep(250);
		}
		// Give a second copy time to connect, if it (wrongly) would.
		await Bun.sleep(3000);
		const mine = auditOf(home).filter((a) => a.pid === child.pid && /^ext_(hello|rejected)$/.test(a.op ?? ""));
		expect(mine.map((a) => a.op)).toEqual(["ext_hello"]);
	}, 120_000);
});
