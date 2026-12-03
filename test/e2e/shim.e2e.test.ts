import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type SessionInfo } from "../../src/protocol.ts";
import { installShim } from "../../src/wrap/shim.ts";
import { cleanupTemp, data, REPO, setupHome, teardown, installReaper, tempDir } from "./helpers.ts";

installReaper();

afterEach(async () => {
	await cleanupTemp();
});

/** Async poll: resolves once `probe` returns a value, or fails at the deadline. */
async function poll<T>(probe: () => Promise<T | undefined>, deadlineMs: number, what: string): Promise<T> {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline) {
		const v = await probe();
		if (v !== undefined) return v;
		await Bun.sleep(500); // E2E poll: no daemon event covers the wrapper/extension handshake
	}
	throw new Error(`timed out waiting for ${what}`);
}

const wrapSocks = (root: string): string[] => readdirSync(root).filter((f) => /^wrap-\d+\.sock$/.test(f));

describe.skipIf(!process.env.OMC_E2E)("omp launched through the shim is wrapped exactly once", () => {
	test("shim wraps real omp: socket, TUI, daemon hello, screen control, clean exit", async () => {
		const { home, client } = await setupHome();
		const shimDir = tempDir("omc-shimbin-");
		const cwd = tempDir("omc-shimcwd-");
		const realOmp = Bun.which("omp");
		expect(realOmp).toBeTruthy();

		try {
			const { target } = installShim(shimDir);
			const PATH = `${shimDir}:${process.env.PATH ?? ""}`;
			// The shim is first on PATH; it must resolve to the real omp behind it, never to itself.
			expect(Bun.which("omp", { PATH })).toBe(target);
			expect(realOmp).not.toBe(target);

			const chunks: Buffer[] = [];
			const proc = Bun.spawn([target, "-e", join(REPO, "src", "extension", "index.ts")], {
				cwd,
				env: { ...process.env, PATH, OMC_HOME: home } as Record<string, string>,
				terminal: { cols: 120, rows: 40, data: (_t, bytes) => void chunks.push(Buffer.from(bytes)) },
			});
			const term = proc.terminal!;
			const chat = "shimE2E";
			const screenText = async (sessionId: string): Promise<string> =>
				data<string>(await client.call(chat, "control", { sessionId, action: "screen" }));

			try {
				// 1. Exactly one wrap socket appears in the daemon's OMC_HOME (omp is wrapped, not double-wrapped).
				const sock = await poll(async () => {
					const s = wrapSocks(home);
					return s.length > 0 ? s : undefined;
				}, 60_000, "a wrap-*.sock");
				expect(sock).toHaveLength(1);

				// 2. The TUI renders on the outer PTY.
				await poll(async () => (Buffer.concat(chunks).length > 0 ? true : undefined), 60_000, "TUI output");

				// 3. The extension's hello reaches the daemon with the wrapper as the control route.
				const live = await poll(
					async () => {
						const list = data<{ sessions: SessionInfo[] }>(await client.call(chat, "sessions", { action: "list" }));
						return list.sessions.find(
							(s) => s.kind === "live" && s.capabilities.screen === "wrapper" && s.capabilities.runCommand === "wrapper",
						);
					},
					120_000,
					"a live session reporting the wrapper route",
				);

				// 4. The daemon's screen control reads TUI text through the wrapper socket.
				const text = await poll(
					async () => {
						const t = await screenText(live.sessionId);
						return t.trim().length > 0 ? t : undefined;
					},
					60_000,
					"non-empty screen text through the wrapper",
				);
				expect(text.trim().length).toBeGreaterThan(0);

				// Still exactly one wrap socket once the session is live.
				expect(wrapSocks(home)).toHaveLength(1);

				// 5. Quit omp cleanly with /exit. omp drops keystrokes until its startup tip has drawn, so wait for it first.
				await poll(
					async () => ((await screenText(live.sessionId)).includes("Tip:") ? true : undefined),
					60_000,
					"omp editor ready (startup tip drawn)",
				);
				term.write("/exit");
				await poll(
					async () => ((await screenText(live.sessionId)).includes("/exit") ? true : undefined),
					60_000,
					"/exit echoed in the editor",
				);
				term.write("\r");
				// The timer must be cleared once omp exits: a late screen call would autostart a daemon in the removed home.
				const { promise: timeout, reject } = Promise.withResolvers<never>();
				const timer = setTimeout(async () => {
					const t = await screenText(live.sessionId).catch((e: Error) => `screen error: ${e.message}`);
					reject(new Error(`omp did not exit after /exit; screen:\n${t}`));
				}, 60_000);
				const code = await Promise.race([proc.exited, timeout]).finally(() => clearTimeout(timer));
				expect(code).toBe(0);
				expect(wrapSocks(home)).toEqual([]);
			} finally {
				try {
					term.close();
				} catch {
					// already closed
				}
				proc.kill();
			}
		} finally {
			teardown(home);
		}
	}, 600_000);
});
