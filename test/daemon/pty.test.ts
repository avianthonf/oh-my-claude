import { afterEach, describe, expect, test } from "bun:test";
import { PtyChild } from "../../src/daemon/pty.ts";
import { expectThenType } from "../../src/daemon/expect.ts";

const children: PtyChild[] = [];

afterEach(async () => {
	for (const c of children.splice(0)) await c.stop();
});

function sh(script: string): PtyChild {
	const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/" };
	const child = new PtyChild(["/bin/sh", "-c", script], { cwd: "/tmp", env });
	children.push(child);
	return child;
}

describe("expectThenType", () => {
	test("types the answer only once the expected prompt is on screen", async () => {
		// Prints a prompt, reads one line, echoes it back with a marker.
		const child = sh('printf "Name? "; read n; printf "got:%s\\n" "$n"; read x');
		const res = await expectThenType(child, /Name\?/, "alice", 10_000);
		expect(res.ok).toBe(true);
		const screen = await waitForScreen(child, /got:alice/);
		expect(screen).toContain("got:alice");
	});

	test("never types when the pattern does not appear", async () => {
		const child = sh('printf "ready"; read n; printf "typed:%s" "$n"; exit 0');
		const res = await expectThenType(child, /never-shown/, "x", 200);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.screen).toContain("ready");
		const screen = await child.screen();
		expect(screen).not.toContain("typed:");
	});
});

describe("PtyChild.inputScreen", () => {
	test("drops a dim inline suggestion so an empty composer reads as an empty prompt", async () => {
		const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/" };
		const child = new PtyChild(["/bin/sh", "-c", "printf '\\342\\235\\257 \\033[2mGood. Restore the PEP 8\\033[0m'; read x"], { cwd: "/tmp", env });
		children.push(child);
		await waitForScreen(child, /Restore the PEP 8/);
		expect(await child.screen()).toContain("Restore the PEP 8");
		expect((await child.inputScreen()).split("\n").pop()).toBe("❯");
	});
});

/** Polls the screen until it matches; the PTY output arrives asynchronously after typing. */
async function waitForScreen(child: PtyChild, re: RegExp): Promise<string> {
	for (;;) {
		const screen = await child.screen();
		if (re.test(screen)) return screen;
		await Bun.sleep(50); // real PTY output is async; no event to await on the terminal
	}
}
