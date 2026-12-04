import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MARKER as SHIM_MARKER } from "./shim.ts";

export const LAUNCHER_MARKER = "# oh-my-claude launcher";
export const LAUNCHER_NAME = "oh-my-claude";

/**
 * Writes an executable `oh-my-claude` launcher into `dir` (default ~/.local/bin) that runs the installed CLI
 * under omp's embedded Bun. Idempotent: an identical launcher is left untouched. Refuses to overwrite a foreign file.
 */
export function installLauncher(dirArg?: string): { target: string; dir: string; onPath: boolean; changed: boolean } {
	const dir = dirArg ?? join(homedir(), ".local", "bin");
	const target = join(dir, LAUNCHER_NAME);
	const script = launcherScript(new URL("../cli.ts", import.meta.url).pathname);
	if (existsSync(target) && !readFileSync(target, "utf8").includes(LAUNCHER_MARKER)) {
		throw new Error(`${target} exists and is not an oh-my-claude launcher; remove it or pass --dir`);
	}
	const onPath = (process.env.PATH ?? "").split(":").includes(dir);
	if (existsSync(target) && readFileSync(target, "utf8") === script) return { target, dir, onPath, changed: false };
	mkdirSync(dir, { recursive: true });
	writeFileSync(target, script);
	chmodSync(target, 0o755);
	return { target, dir, onPath, changed: true };
}

/** True when `dir` already holds the launcher that installLauncher would write. Read-only. */
export function launcherIsCurrent(dir: string): boolean {
	const target = join(dir, LAUNCHER_NAME);
	return existsSync(target) && readFileSync(target, "utf8") === launcherScript(new URL("../cli.ts", import.meta.url).pathname);
}

/**
 * Resolves the first omp on PATH that is not an oh-my-claude omp shim (files containing the shim marker), then runs
 * the installed CLI with omp's embedded Bun. The CLI path is absolute, so the launcher works from any cwd.
 */
function launcherScript(cli: string): string {
	return `#!/bin/sh
${LAUNCHER_MARKER}
real=""
IFS=:
for d in $PATH; do
  [ -n "$d" ] || continue
  [ -x "$d/omp" ] || continue
  if head -c 256 "$d/omp" 2>/dev/null | grep -F -q ${shQuote(SHIM_MARKER)}; then continue; fi
  real="$d/omp"; break
done
unset IFS
if [ -z "$real" ]; then
  echo "oh-my-claude: no real omp found on PATH" >&2
  exit 127
fi
BUN_BE_BUN=1 exec "$real" ${shQuote(cli)} "$@"
`;
}

function shQuote(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}
