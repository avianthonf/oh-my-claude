import { run, type RunResult } from "./exec.ts";

const LEASE_TIMEOUT_MS = 30_000;
const POLL_MS = 250;

/**
 * True only when `omp session lease --json -- <id>` positively reports no lease. Its output (verified on omp
 * 19.3.0) is `{"held": [ids], "unknown": [ids]}`. A non-zero exit, unparsable output or any other shape counts
 * as held: the caller must not take over a session it cannot prove is free.
 */
export function leaseFree(r: RunResult): boolean {
	if (r.code !== 0) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(r.stdout);
	} catch {
		return false;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
	const { held, unknown } = parsed as Record<string, unknown>;
	return Array.isArray(held) && Array.isArray(unknown) && held.length === 0 && unknown.length === 0;
}

/** Polls the lease of session `id` until it is provably free; throws at the deadline (fail closed). */
export async function waitLeaseFree(omp: string, id: string, timeoutMs = LEASE_TIMEOUT_MS): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let free = false;
		try {
			free = leaseFree(await run([omp, "session", "lease", "--json", "--", id]));
		} catch {
			free = false; // the binary could not be spawned: the lease cannot be verified
		}
		if (free) return;
		if (Date.now() >= deadline) {
			throw new Error(`session ${id} lease still held or unverifiable after ${timeoutMs / 1000} s`);
		}
		await Bun.sleep(POLL_MS);
	}
}
