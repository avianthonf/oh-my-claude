import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Subprocess } from "bun";
import type { ExecResult } from "../protocol.ts";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Environment for every child the daemon spawns. The daemon may itself run under omp's embedded Bun
 * (`BUN_BE_BUN=1`); a child `omp collab ...` inheriting it would act as bun and fail with "Script not found".
 */
export function childEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(base)) if (v !== undefined && k !== "BUN_BE_BUN") env[k] = v;
	return env;
}

/** Runs a command to completion and captures its output. Rejects only if the binary cannot be spawned. */
export async function run(argv: string[]): Promise<RunResult> {
	const p = Bun.spawn(argv, { env: childEnv(), stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
	return { code: await p.exited, stdout, stderr };
}

/** A bash command still running after this long is returned as a background job. */
export const BASH_CAP_MS = 40_000;
/** Captured output per stream; anything past this is dropped and flagged `truncated`. */
const OUTPUT_CAP = 1 << 20;
/** A finished job whose result nobody fetched is forgotten after this long. */
const JOB_RETAIN_MS = 10 * 60_000;

/**
 * Resolves `rel` against `root` and returns the real directory path. Rejects anything outside `root`,
 * including via symlinks, and anything that is not an existing directory.
 */
export function resolveInside(root: string, rel: string): string {
	const realRoot = realpathSync(root);
	const abs = realpathSync(resolve(realRoot, rel));
	const inside = relative(realRoot, abs);
	if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
		throw new Error(`cwd ${rel} escapes the session root`);
	}
	if (!statSync(abs).isDirectory()) throw new Error(`cwd ${rel} is not a directory`);
	return abs;
}

class Job {
	readonly sessionId: string;
	readonly proc: Subprocess<"ignore", "pipe", "pipe">;
	readonly done: Promise<void>;
	stdout = "";
	stderr = "";
	truncated = false;
	exitCode?: number;

	constructor(sessionId: string, command: string, cwd: string) {
		this.sessionId = sessionId;
		this.proc = Bun.spawn(["sh", "-c", command], { cwd, env: childEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		this.done = Promise.all([
			this.pump(this.proc.stdout, "stdout"),
			this.pump(this.proc.stderr, "stderr"),
			this.proc.exited.then((c: number) => {
				this.exitCode = c;
			}),
		]).then(() => undefined);
	}

	get running(): boolean {
		return this.exitCode === undefined;
	}

	private async pump(stream: ReadableStream<Uint8Array>, key: "stdout" | "stderr"): Promise<void> {
		const dec = new TextDecoder();
		for await (const chunk of stream) this.append(key, dec.decode(chunk, { stream: true }));
		this.append(key, dec.decode());
	}

	private append(key: "stdout" | "stderr", text: string): void {
		const room = OUTPUT_CAP - this[key].length;
		if (text.length > room) this.truncated = true;
		if (room > 0) this[key] += text.slice(0, room);
	}
}

/** Bash commands run in the session root. Each has a 40 s cap; past it the command keeps running as a job. */
export class BashJobs {
	readonly #jobs = new Map<string, Job>();

	/** Runs `command` in `cwd` (already resolved inside the session root). */
	async run(sessionId: string, cwd: string, command: string, capMs = BASH_CAP_MS): Promise<ExecResult> {
		const job = new Job(sessionId, command, cwd);
		const cap = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => cap.resolve(true), capMs);
		const capped = await Promise.race([job.done.then(() => false), cap.promise]);
		clearTimeout(timer);
		if (!capped) {
			return { timedOut: false, running: false, exitCode: job.exitCode, stdout: job.stdout, stderr: job.stderr, truncated: job.truncated };
		}
		const jobId = randomUUID();
		this.#jobs.set(jobId, job);
		job.done.then(() => {
			const t = setTimeout(() => this.#jobs.delete(jobId), JOB_RETAIN_MS);
			t.unref?.();
		});
		return { timedOut: true, jobId, running: true, stdout: job.stdout, stderr: job.stderr, truncated: job.truncated };
	}

	/** Output so far for a job of `sessionId`. A finished job is released once its result is returned. */
	fetch(sessionId: string, jobId: string): ExecResult {
		const job = this.#jobs.get(jobId);
		if (!job || job.sessionId !== sessionId) throw new Error(`no job ${jobId} in session ${sessionId}`);
		const out: ExecResult = { timedOut: true, jobId, running: job.running, exitCode: job.exitCode, stdout: job.stdout, stderr: job.stderr, truncated: job.truncated };
		if (!job.running) this.#jobs.delete(jobId);
		return out;
	}

	/** Kills every running job; called on daemon shutdown. */
	killAll(): void {
		for (const job of this.#jobs.values()) if (job.running) job.proc.kill();
	}
}
