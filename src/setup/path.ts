/**
 * SPEC §7 steps 1 and 2: the launcher on PATH, and the optional omp shim.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { LAUNCHER_NAME, installLauncher, launcherIsCurrent } from "../wrap/launcher.ts";
import { MARKER as SHIM_MARKER, installShim } from "../wrap/shim.ts";
import type { SetupContext, SetupStep } from "./wizard.ts";

export const PATH_MARKER = "# added by oh-my-claude setup";

export interface PathDeps {
	home: string;
	platform: string;
	shell: string | undefined;
	pathEnv: string;
	launcherDir: string;
	launcherIsCurrent(dir: string): boolean;
	installLauncher(dir: string): { changed: boolean; target: string };
	readFile(path: string): string | null;
	appendFile(path: string, text: string): void;
	mkdirp(dir: string): void;
}

export type PathPlan = { kind: "rc"; file: string; line: string; reason: string } | { kind: "manual"; line: string };

/** Which startup file puts `dir` on PATH for this shell and platform. Pure. */
export function pathPlan(platform: string, shell: string | undefined, home: string, dir: string): PathPlan {
	const name = basename(shell ?? "");
	const mac = platform === "darwin";
	const posixLine = `export PATH="${dir}:$PATH"  ${PATH_MARKER}`;
	if (name === "fish") {
		return {
			kind: "rc",
			file: join(home, ".config", "fish", "conf.d", "oh-my-claude.fish"),
			line: `fish_add_path "${dir}"  ${PATH_MARKER}`,
			reason: "fish reads every file in conf.d/ when it starts.",
		};
	}
	if (name === "zsh") {
		return mac
			? {
					kind: "rc",
					file: join(home, ".zprofile"),
					line: posixLine,
					reason:
						"macOS Terminal opens login shells, and zsh reads ~/.zprofile for login shells, so every new window gets this PATH. ~/.zshrc would also work for interactive shells; ~/.zprofile is the one that covers login sessions.",
				}
			: {
					kind: "rc",
					file: join(home, ".zshrc"),
					line: posixLine,
					reason: "Linux terminals open interactive shells, which zsh configures from ~/.zshrc.",
				};
	}
	if (name === "bash") {
		return mac
			? {
					kind: "rc",
					file: join(home, ".bash_profile"),
					line: posixLine,
					reason: "macOS Terminal opens login shells, which bash reads from ~/.bash_profile (not ~/.bashrc).",
				}
			: {
					kind: "rc",
					file: join(home, ".bashrc"),
					line: posixLine,
					reason: "Linux terminals open interactive non-login shells, which bash reads from ~/.bashrc.",
				};
	}
	return { kind: "manual", line: posixLine };
}

function readIfExists(path: string): string | null {
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function pathStep(deps: Partial<PathDeps> = {}): SetupStep {
	const home = deps.home ?? homedir();
	const d: PathDeps = {
		home,
		platform: process.platform,
		shell: process.env.SHELL,
		pathEnv: process.env.PATH ?? "",
		launcherDir: join(home, ".local", "bin"),
		launcherIsCurrent,
		installLauncher,
		readFile: readIfExists,
		appendFile: (path, text) => appendFileSync(path, text),
		mkdirp: (dir) => mkdirSync(dir, { recursive: true }),
		...deps,
	};
	const dir = d.launcherDir;
	const launcher = join(dir, LAUNCHER_NAME);
	const plan = () => pathPlan(d.platform, d.shell, d.home, dir);

	return {
		id: "path",
		title: "Put the oh-my-claude launcher on PATH",
		async isDone() {
			if (!d.launcherIsCurrent(dir)) return null;
			if (d.pathEnv.split(":").includes(dir)) return `${launcher} is current and ${dir} is on PATH`;
			const p = plan();
			if (p.kind === "rc" && d.readFile(p.file)?.includes(PATH_MARKER)) {
				return `${p.file} already adds ${dir} to PATH; open a new terminal`;
			}
			return null;
		},
		async run(ctx: SetupContext) {
			if (!d.launcherIsCurrent(dir)) {
				const ok = await ctx.confirm(
					`Install the oh-my-claude launcher at ${launcher}? It runs the installed CLI under omp's embedded Bun.`,
					true,
				);
				if (!ok) return { status: "skipped", reason: "launcher not installed" };
				try {
					const r = d.installLauncher(dir);
					if (r.changed) ctx.changed(`wrote launcher ${r.target}`);
				} catch (e) {
					return { status: "failed", message: (e as Error).message };
				}
			}
			if (d.pathEnv.split(":").includes(dir)) return { status: "done" };

			const p = plan();
			if (p.kind === "manual") {
				ctx.print(`Unrecognised shell; add this line to your shell's startup file so ${dir} is on PATH:`);
				ctx.print(`  ${p.line}`);
				return { status: "skipped", reason: "shell not recognised; add the line above yourself" };
			}
			if (d.readFile(p.file)?.includes(PATH_MARKER)) {
				ctx.print(`${p.file} already adds ${dir}; open a new terminal for PATH to take effect`);
				return { status: "done" };
			}
			const question = `${p.reason}\nAdd ${dir} to PATH by appending this line to ${p.file}:\n  ${p.line}\nAppend it?`;
			if (!(await ctx.confirm(question, true))) {
				return { status: "skipped", reason: `PATH line not added to ${p.file}` };
			}
			const existing = d.readFile(p.file) ?? "";
			d.mkdirp(dirname(p.file));
			const sep = existing === "" || existing.endsWith("\n") ? "" : "\n";
			d.appendFile(p.file, `${sep}${p.line}\n`);
			ctx.changed(`appended to ${p.file}: ${p.line}`);
			ctx.print("open a new terminal for PATH to take effect");
			return { status: "done" };
		},
	};
}

export interface ShimDeps {
	/** Directory the omp shim goes into (default ~/.local/bin). */
	dir: string;
	readFile(path: string): string | null;
	installShim(dir: string): { target: string };
}

export function shimStep(deps: Partial<ShimDeps> = {}): SetupStep {
	const d: ShimDeps = {
		dir: join(homedir(), ".local", "bin"),
		readFile: readIfExists,
		installShim,
		...deps,
	};
	const target = join(d.dir, "omp");
	return {
		id: "shim",
		title: "Optional: run omp through the oh-my-claude shim",
		async isDone() {
			return d.readFile(target)?.includes(SHIM_MARKER) ? `${target} is the oh-my-claude shim` : null;
		},
		async run(ctx: SetupContext) {
			const existing = d.readFile(target);
			if (existing !== null && !existing.includes(SHIM_MARKER)) {
				return {
					status: "failed",
					message: `${target} exists and is not an oh-my-claude shim; move it aside and rerun setup`,
				};
			}
			const question = `Install the omp shim at ${target}? It makes plain \`omp\` run inside a wrapper so Claude can answer dialogs and type slash commands.`;
			if (!(await ctx.confirm(question, false))) {
				return { status: "skipped", reason: `declined; ${target} unchanged` };
			}
			try {
				d.installShim(d.dir);
			} catch (e) {
				return { status: "failed", message: (e as Error).message };
			}
			ctx.changed(`wrote shim ${target}`);
			return { status: "done" };
		},
	};
}
