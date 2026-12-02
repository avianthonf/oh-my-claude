import { appendFileSync } from "node:fs";

/** Appends one JSONL audit record. Best-effort: a failed audit write must never fail the client call. */
export function audit(file: string, entry: Record<string, unknown>): void {
	try {
		appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
	} catch {
		// swallowed on purpose; see doc comment
	}
}
