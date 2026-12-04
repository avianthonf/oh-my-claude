import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATH_MARKER, pathStep, shimStep } from "../../src/setup/path.ts";
import { type SetupContext, type SetupIo, type SetupStep, makeContext } from "../../src/setup/wizard.ts";
import { MARKER as SHIM_MARKER } from "../../src/wrap/shim.ts";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function tempHome(): string {
	const h = mkdtempSync(join(tmpdir(), "omc-path-"));
	roots.push(h);
	return h;
}

function scriptedIo(answers: boolean[]) {
	const lines: string[] = [];
	const asked: string[] = [];
	const io: SetupIo = {
		print: (l) => lines.push(l),
		interactive: true,
		async ask(q) {
			asked.push(q);
			return answers.shift() ?? false;
		},
	};
	return { io, lines, asked };
}

/** Runs a step's run() with scripted answers. */
async function runStep(step: SetupStep, answers: boolean[], opts = { yes: false, dryRun: false }) {
	const { io, lines, asked } = scriptedIo(answers);
	const changes: string[] = [];
	const ctx: SetupContext = makeContext(io, opts, changes);
	const outcome = await step.run(ctx);
	return { outcome, lines, asked, changes };
}

/** Calls isDone() with a context that never prompts. */
async function doneReason(step: SetupStep): Promise<string | null> {
	const { io } = scriptedIo([]);
	return step.isDone(makeContext(io, { yes: false, dryRun: false }, []));
}

function pathStepFor(h: string, overrides: { platform?: string; shell?: string; pathEnv?: string } = {}) {
	return pathStep({
		home: h,
		platform: overrides.platform ?? "darwin",
		shell: overrides.shell ?? "/bin/zsh",
		pathEnv: overrides.pathEnv ?? "/usr/bin:/bin",
		launcherDir: join(h, ".local", "bin"),
	});
}

test("already on PATH: installs the launcher and never edits an rc file", async () => {
	const h = tempHome();
	const launcherDir = join(h, ".local", "bin");
	const step = pathStepFor(h, { pathEnv: `/usr/bin:${launcherDir}` });
	const r = await runStep(step, [true]);
	expect(r.outcome.status).toBe("done");
	expect(r.asked).toHaveLength(1);
	expect(existsSync(join(h, ".zprofile"))).toBe(false);
	expect(existsSync(join(h, ".zshrc"))).toBe(false);
});

test("macOS zsh appends the exact line to ~/.zprofile", async () => {
	const h = tempHome();
	const launcherDir = join(h, ".local", "bin");
	const r = await runStep(pathStepFor(h, { platform: "darwin", shell: "/bin/zsh" }), [true, true]);
	expect(r.outcome.status).toBe("done");
	expect(readFileSync(join(h, ".zprofile"), "utf8")).toBe(`export PATH="${launcherDir}:$PATH"  ${PATH_MARKER}\n`);
	expect(existsSync(join(h, ".zshrc"))).toBe(false);
	expect(r.lines).toContain("open a new terminal for PATH to take effect");
});

test("linux bash appends to ~/.bashrc, not ~/.bash_profile", async () => {
	const h = tempHome();
	const launcherDir = join(h, ".local", "bin");
	const r = await runStep(pathStepFor(h, { platform: "linux", shell: "/bin/bash" }), [true, true]);
	expect(r.outcome.status).toBe("done");
	expect(readFileSync(join(h, ".bashrc"), "utf8")).toBe(`export PATH="${launcherDir}:$PATH"  ${PATH_MARKER}\n`);
	expect(existsSync(join(h, ".bash_profile"))).toBe(false);
});

test("a rerun sees the marked line as done and never appends it twice", async () => {
	const h = tempHome();
	const step = pathStepFor(h, { platform: "linux", shell: "/bin/zsh" });
	await runStep(step, [true, true]);
	const before = readFileSync(join(h, ".zshrc"), "utf8");
	expect(await doneReason(step)).toMatch(/open a new terminal/);
	const r = await runStep(step, []);
	expect(r.outcome.status).toBe("done");
	expect(r.asked).toEqual([]);
	expect(readFileSync(join(h, ".zshrc"), "utf8")).toBe(before);
});

test("declining the PATH prompt leaves the rc file untouched", async () => {
	const h = tempHome();
	const r = await runStep(pathStepFor(h, { platform: "darwin", shell: "/bin/zsh" }), [true, false]);
	expect(r.outcome.status).toBe("skipped");
	expect(existsSync(join(h, ".zprofile"))).toBe(false);
});

test("fish writes a conf.d file using fish_add_path", async () => {
	const h = tempHome();
	const launcherDir = join(h, ".local", "bin");
	const r = await runStep(pathStepFor(h, { shell: "/opt/homebrew/bin/fish" }), [true, true]);
	expect(r.outcome.status).toBe("done");
	expect(readFileSync(join(h, ".config", "fish", "conf.d", "oh-my-claude.fish"), "utf8")).toBe(
		`fish_add_path "${launcherDir}"  ${PATH_MARKER}\n`,
	);
});

test("an unknown shell edits nothing and prints the line to add", async () => {
	const h = tempHome();
	const launcherDir = join(h, ".local", "bin");
	const r = await runStep(pathStepFor(h, { platform: "linux", shell: "/bin/tcsh" }), [true]);
	expect(r.outcome.status).toBe("skipped");
	expect(r.lines).toContain(`  export PATH="${launcherDir}:$PATH"  ${PATH_MARKER}`);
	expect(r.asked).toHaveLength(1);
	expect(existsSync(join(h, ".bashrc"))).toBe(false);
	expect(existsSync(join(h, ".zshrc"))).toBe(false);
});

test("shim declined leaves omp untouched", async () => {
	const dir = join(tempHome(), "bin");
	const r = await runStep(shimStep({ dir }), [false]);
	expect(r.outcome.status).toBe("skipped");
	expect(existsSync(join(dir, "omp"))).toBe(false);
	expect(r.asked[0]).toContain("plain `omp` run inside a wrapper");
});

test("shim accepted writes our shim, and a rerun sees it as done", async () => {
	const dir = join(tempHome(), "bin");
	const step = shimStep({ dir });
	const r = await runStep(step, [true]);
	expect(r.outcome.status).toBe("done");
	expect(readFileSync(join(dir, "omp"), "utf8")).toContain(SHIM_MARKER);
	expect(await doneReason(step)).not.toBeNull();
});

test("a foreign omp is reported as failed and never overwritten", async () => {
	const dir = join(tempHome(), "bin");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "omp"), "#!/bin/sh\necho real\n");
	const r = await runStep(shimStep({ dir }), [true]);
	expect(r.outcome.status).toBe("failed");
	expect(r.asked).toEqual([]);
	expect(readFileSync(join(dir, "omp"), "utf8")).toBe("#!/bin/sh\necho real\n");
});
