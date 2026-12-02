import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BashJobs, childEnv, resolveInside, run } from "../../src/daemon/exec.ts";

const roots: string[] = [];
function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "omc-exec-"));
	roots.push(root);
	mkdirSync(join(root, "sub"));
	return root;
}
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("resolveInside", () => {
	test("accepts the root and directories below it", () => {
		const root = makeRoot();
		expect(resolveInside(root, ".")).toBe(resolveInside(root, "./sub/.."));
		expect(resolveInside(root, "sub")).toBe(join(resolveInside(root, "."), "sub"));
	});
	test("rejects relative escapes", () => {
		const root = makeRoot();
		expect(() => resolveInside(root, "..")).toThrow("escapes");
		expect(() => resolveInside(root, "sub/../../")).toThrow("escapes");
	});
	test("rejects absolute paths outside the root", () => {
		expect(() => resolveInside(makeRoot(), "/etc")).toThrow("escapes");
	});
	test("rejects a symlink that points outside the root", () => {
		const root = makeRoot();
		const outside = makeRoot();
		symlinkSync(outside, join(root, "link"));
		expect(() => resolveInside(root, "link")).toThrow("escapes");
	});
	test("rejects a file and a missing path", () => {
		const root = makeRoot();
		writeFileSync(join(root, "f.txt"), "x");
		expect(() => resolveInside(root, "f.txt")).toThrow("not a directory");
		expect(() => resolveInside(root, "missing")).toThrow();
	});
});

describe("BashJobs", () => {
	test("a fast command returns its output and exit code", async () => {
		const jobs = new BashJobs();
		const r = await jobs.run("s1", makeRoot(), "echo hi; echo err >&2; exit 3");
		expect(r).toMatchObject({ timedOut: false, running: false, exitCode: 3, stdout: "hi\n", stderr: "err\n" });
	});

	test("a command past the cap returns a jobId; fetch reports progress then the final result", async () => {
		const jobs = new BashJobs();
		const cwd = makeRoot();
		const r = await jobs.run("s1", cwd, "echo start; sleep 0.6; echo end", 150);
		expect(r.timedOut).toBe(true);
		expect(r.running).toBe(true);
		expect(r.jobId).toBeString();
		const mid = jobs.fetch("s1", r.jobId as string);
		expect(mid.running).toBe(true);
		expect(mid.stdout).toContain("start");
		await Bun.sleep(900);
		const done = jobs.fetch("s1", r.jobId as string);
		expect(done).toMatchObject({ running: false, exitCode: 0, stdout: "start\nend\n" });
		expect(() => jobs.fetch("s1", r.jobId as string)).toThrow("no job");
	});

	test("a job is only visible to the session that started it", async () => {
		const jobs = new BashJobs();
		const r = await jobs.run("s1", makeRoot(), "sleep 0.5", 50);
		expect(() => jobs.fetch("other", r.jobId as string)).toThrow("no job");
		jobs.killAll();
	});
});

describe("childEnv", () => {
	test("drops BUN_BE_BUN so an omp child runs as omp, not as its embedded Bun", () => {
		const env = childEnv({ BUN_BE_BUN: "1", PATH: "/usr/bin", GONE: undefined });
		expect(env).toEqual({ PATH: "/usr/bin" });
	});
	test("a command run by the daemon never sees BUN_BE_BUN, even when the daemon has it", async () => {
		const saved = process.env.BUN_BE_BUN;
		process.env.BUN_BE_BUN = "1";
		try {
			const r = await run(["/bin/sh", "-c", 'printf "%s" "${BUN_BE_BUN:-unset}"']);
			expect(r).toMatchObject({ code: 0, stdout: "unset" });
		} finally {
			if (saved === undefined) delete process.env.BUN_BE_BUN;
			else process.env.BUN_BE_BUN = saved;
		}
	});
});
