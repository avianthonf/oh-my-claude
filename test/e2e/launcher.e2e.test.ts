import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installLauncher } from "../../src/wrap/launcher.ts";
import { teardown, installReaper, trackHome } from "./helpers.ts";

installReaper();

/** Runs `cmd` with the given env; `stdin` is written then closed. */
async function run(cmd: string[], env: Record<string, string>, stdin?: string) {
	const proc = Bun.spawn(cmd, { env, stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
	if (stdin !== undefined && proc.stdin) {
		proc.stdin.write(stdin);
		await proc.stdin.end();
	}
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, code };
}

describe.skipIf(!process.env.OMC_E2E)("oh-my-claude launcher on a clean PATH", () => {
	test("remote status and mcp tools/list work through the installed launcher", async () => {
		const realOmp = Bun.which("omp");
		expect(realOmp).toBeTruthy();
		const home = mkdtempSync(join(tmpdir(), "omc-launch-home-"));
		const tmpbin = mkdtempSync(join(tmpdir(), "omc-launch-bin-"));
		const omcHome = join(home, "run");
		trackHome(omcHome);
		try {
			// Only the real omp (via symlink) is visible besides the system dirs.
			symlinkSync(realpathSync(realOmp!), join(tmpbin, "omp"));
			const { target } = installLauncher(tmpbin);
			chmodSync(target, 0o755);
			const env: Record<string, string> = {
				HOME: home,
				OMC_HOME: omcHome,
				PATH: [tmpbin, "/usr/bin", "/bin"].join(":"),
				TMPDIR: tmpdir(),
			};

			const status = await run([target, "remote", "status"], env);
			expect(status.code).toBe(0);
			expect(status.stdout.length).toBeGreaterThan(0);

			const rpc = [
				{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } },
				{ jsonrpc: "2.0", method: "notifications/initialized" },
				{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			]
				.map((m) => JSON.stringify(m))
				.join("\n")
				.concat("\n");
			const mcp = await run([target, "mcp"], env, rpc);
			const replies = mcp.stdout
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l) as { id?: number; result?: { tools?: unknown[] } });
			const list = replies.find((r) => r.id === 2);
			expect(list?.result?.tools?.length ?? 0).toBeGreaterThan(0);
		} finally {
			teardown(omcHome);
			rmSync(home, { recursive: true, force: true });
			rmSync(tmpbin, { recursive: true, force: true });
		}
	}, 120_000);
});
