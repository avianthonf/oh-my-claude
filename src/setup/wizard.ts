/**
 * `oh-my-claude setup`: an ordered list of steps. Each step first checks whether it is already done and skips itself,
 * so the wizard is safe to re-run. Every change a step makes is printed.
 */

export interface SetupIo {
	print(line: string): void;
	/** Raw yes/no prompt; resolves the user's answer. Only called when interactive and not `--yes`. */
	ask(question: string, defaultYes: boolean): Promise<boolean>;
	/** stdin and stdout are terminals. */
	interactive: boolean;
}

export interface SetupOptions {
	/** Approve every prompt; each approval and each change is still printed. */
	yes: boolean;
	/** Print what would change, change nothing. */
	dryRun: boolean;
}

export interface SetupContext extends SetupOptions {
	print(line: string): void;
	/**
	 * Asks before a change. `--yes` approves but prints the question and the approval; `--dry-run` declines and
	 * prints the question; a non-interactive run without `--yes` declines and says how to proceed.
	 */
	confirm(question: string, defaultYes: boolean): Promise<boolean>;
	/** Records and prints a change the step made. */
	changed(what: string): void;
}

export type StepOutcome =
	| { status: "done" }
	/** The user declined or the step chose not to act; the wizard continues. */
	| { status: "skipped"; reason: string }
	/** The step could not complete; later steps that depend on it should not run. */
	| { status: "failed"; message: string };

export interface SetupStep {
	id: string;
	title: string;
	/** Returns a short reason when nothing needs doing (the step is skipped), or null when it must run. */
	isDone(ctx: SetupContext): Promise<string | null>;
	run(ctx: SetupContext): Promise<StepOutcome>;
	/** Stop the wizard when this step fails (later steps need it). Default false. */
	required?: boolean;
}

export interface SetupReport {
	results: { id: string; status: "already" | StepOutcome["status"]; detail?: string }[];
	changes: string[];
	exitCode: number;
}

export function makeContext(io: SetupIo, opts: SetupOptions, changes: string[]): SetupContext {
	return {
		...opts,
		print: io.print,
		changed(what) {
			changes.push(what);
			io.print(`${opts.dryRun ? "would change" : "changed"}: ${what}`);
		},
		async confirm(question, defaultYes) {
			if (opts.dryRun) {
				io.print(`${question} [dry run: not changed]`);
				return false;
			}
			if (opts.yes) {
				io.print(`${question} yes (--yes)`);
				return true;
			}
			if (!io.interactive) {
				io.print(`${question} no (not a terminal; rerun interactively or with --yes)`);
				return false;
			}
			return io.ask(question, defaultYes);
		},
	};
}

/** Runs the steps in order. Exit code 1 if any step failed. */
export async function runSetup(steps: SetupStep[], io: SetupIo, opts: SetupOptions): Promise<SetupReport> {
	const changes: string[] = [];
	const ctx = makeContext(io, opts, changes);
	const results: SetupReport["results"] = [];
	let failed = false;
	for (const [i, step] of steps.entries()) {
		io.print(`\n[${i + 1}/${steps.length}] ${step.title}`);
		const already = await step.isDone(ctx);
		if (already !== null) {
			io.print(`already done: ${already}`);
			results.push({ id: step.id, status: "already", detail: already });
			continue;
		}
		const out = await step.run(ctx);
		if (out.status === "skipped") io.print(`skipped: ${out.reason}`);
		if (out.status === "failed") io.print(`failed: ${out.message}`);
		results.push({
			id: step.id,
			status: out.status,
			detail: out.status === "skipped" ? out.reason : out.status === "failed" ? out.message : undefined,
		});
		if (out.status === "failed") {
			failed = true;
			if (step.required) {
				io.print("stopping: later steps need this one. Fix it and rerun `oh-my-claude setup`.");
				break;
			}
		}
	}
	if (changes.length) {
		io.print(`\n${opts.dryRun ? "would change" : "changes made"}:`);
		for (const c of changes) io.print(`- ${c}`);
	} else io.print("\nno changes made");
	return { results, changes, exitCode: failed ? 1 : 0 };
}

/** Terminal IO: prompts on stdin with a [Y/n] or [y/N] suffix. */
export function terminalIo(): SetupIo {
	return {
		print: (line) => console.log(line),
		interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		async ask(question, defaultYes) {
			const answer = prompt(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"}`)?.trim().toLowerCase() ?? "";
			return answer === "" ? defaultYes : answer === "y" || answer === "yes";
		},
	};
}
