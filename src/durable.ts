import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

/** The two roots migration needs; `paths()` returns both. */
export interface StateRoots {
	root: string;
	state: string;
}

/** Files and dirs that moved from the runtime root to the durable state root. */
const MOVED = ["remote.json", "oauth.json", "tsnet"] as const;

/**
 * Creates the durable state root (0700) and moves any legacy copies from the runtime root once: an entry
 * moves only when the old one exists and the new one does not. Idempotent; safe on every daemon start.
 */
export function migrateState(layout: StateRoots): string[] {
	mkdirSync(layout.state, { recursive: true, mode: 0o700 });
	const moved: string[] = [];
	if (layout.state === layout.root) return moved;
	for (const name of MOVED) {
		const from = join(layout.root, name);
		const to = join(layout.state, name);
		if (!existsSync(from) || existsSync(to)) continue;
		mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
		renameSync(from, to);
		moved.push(name);
	}
	return moved;
}
