import { afterEach, describe, expect, test } from "bun:test";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { childEnv } from "../../src/daemon/exec.ts";
import { resolveOmp } from "../../src/daemon/omp.ts";
import { PtyChild } from "../../src/daemon/pty.ts";
import { paths } from "../../src/protocol.ts";
import { cleanupTemp, mockEnv, readIfExists, setupHome, teardown, installReaper, tempDir } from "./helpers.ts";

installReaper();

const EXTENSION = join(import.meta.dir, "..", "..", "src", "extension", "index.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	await cleanupTemp();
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
	test("two copies of the extension in one omp process connect once", async () => {
		const { home } = await setupHome();
		cleanups.push(() => teardown(home));
		const cwd = tempDir("omc-cwd-");
		// A copy at another path is a separate module instance, as with the daemon's `-e` plus the installed plugin.
		const copy = tempDir("omc-extcopy-");
		cpSync(join(import.meta.dir, "..", "..", "src"), join(copy, "src"), { recursive: true });

		const omp = resolveOmp();
		if (!omp) throw new Error("omp not on PATH");
		// --no-extensions keeps the user's installed plugin out, so exactly these two copies load. NODE_ENV=test skips the launcher write.
		const child = new PtyChild([omp, "--no-extensions", "-e", EXTENSION, "-e", join(copy, "src", "extension", "index.ts")], {
			cwd,
			env: { ...childEnv(), ...mockEnv(), OMC_HOME: home, NODE_ENV: "test" },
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
