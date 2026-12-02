import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** The plugin's `src/` directory: the code that the daemon and the extension run. */
export const SRC_DIR = fileURLToPath(new URL(".", import.meta.url));

/**
 * Content hash of every file under `dir` (paths and bytes, in sorted order). Equal hash means same code,
 * whatever the install method; reinstalling unchanged code keeps the hash.
 */
export function codeHash(dir = SRC_DIR): string {
	const h = createHash("sha256");
	const files: string[] = [];
	const walk = (d: string): void => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) files.push(p);
		}
	};
	walk(dir);
	for (const f of files.sort()) {
		h.update(relative(dir, f));
		h.update("\0");
		h.update(readFileSync(f));
		h.update("\0");
	}
	return h.digest("hex").slice(0, 16);
}
