import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const MARKER = "# oh-my-claude omp shim";

/** Writes an executable `omp` shim into `dir` (default ~/.local/bin). Idempotent; refuses to overwrite a foreign file. */
export function installShim(dirArg?: string): { target: string; dir: string; onPath: boolean } {
	const dir = dirArg ?? join(homedir(), ".local", "bin");
	const target = join(dir, "omp");
	if (existsSync(target) && !readFileSync(target, "utf8").includes(MARKER)) {
		throw new Error(`${target} exists and is not an oh-my-claude shim; remove it or pass --dir`);
	}
	const cli = new URL("../cli.ts", import.meta.url).pathname;
	mkdirSync(dir, { recursive: true });
	writeFileSync(target, shimScript(cli));
	chmodSync(target, 0o755);
	const onPath = (process.env.PATH ?? "").split(":").includes(dir);
	return { target, dir, onPath };
}

/**
 * Finds the first omp on PATH that is not this shim. On an interactive stdin it runs the omp binary as its
 * embedded Bun (BUN_BE_BUN=1) to execute the wrapper; otherwise, or if the wrapper is gone, it execs omp directly.
 */
function shimScript(cli: string): string {
	return `#!/bin/sh
${MARKER}
self="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"
real=""
IFS=:
for d in $PATH; do
  [ -n "$d" ] || continue
  [ -x "$d/omp" ] || continue
  dir="$(cd "$d" 2>/dev/null && pwd -P)" || continue
  if [ "$dir/omp" != "$self" ]; then real="$dir/omp"; break; fi
done
unset IFS
if [ -z "$real" ]; then
  echo "oh-my-claude shim: no omp found on PATH besides this shim" >&2
  exit 127
fi
if [ -t 0 ] && [ -t 1 ] && [ -f ${shQuote(cli)} ]; then
  BUN_BE_BUN=1 exec "$real" ${shQuote(cli)} wrap "$real" "$@"
fi
exec "$real" "$@"
`;
}

function shQuote(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}
