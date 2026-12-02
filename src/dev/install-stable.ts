import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codeHash } from "../version.ts";

/** Where the frozen install lives: a detached git worktree of the repo, outside the working tree. */
export const STABLE_DIR = join(homedir(), ".omp", "oh-my-claude", "stable");

function run(cmd: string[], cwd?: string, env?: NodeJS.ProcessEnv): string {
	const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, env, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`${cmd.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
	return r.stdout.trim();
}

/**
 * Installs the plugin from a committed revision so uncommitted edits in the repo never go live:
 * checks `rev` out (detached) in STABLE_DIR, installs its dependencies, and links it with `omp plugin install`.
 * Re-running with a newer revision updates the install in place.
 */
export function installStable(repo: string, rev = "HEAD"): { dir: string; commit: string; hash: string } {
	const commit = run(["git", "-C", repo, "rev-parse", "--verify", `${rev}^{commit}`]);
	if (existsSync(STABLE_DIR)) run(["git", "-C", STABLE_DIR, "checkout", "--detach", "--quiet", commit]);
	else run(["git", "-C", repo, "worktree", "add", "--detach", STABLE_DIR, commit]);
	// The CLI runs on Bun or on omp's embedded Bun; BUN_BE_BUN makes the latter act as bun.
	run([process.execPath, "install", "--frozen-lockfile"], STABLE_DIR, { ...process.env, BUN_BE_BUN: "1" });
	const { BUN_BE_BUN: _, ...env } = process.env;
	run(["omp", "plugin", "install", STABLE_DIR], undefined, env);
	return { dir: STABLE_DIR, commit, hash: codeHash(join(STABLE_DIR, "src")) };
}
