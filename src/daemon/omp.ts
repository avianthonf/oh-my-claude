import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { MARKER } from "../wrap/shim.ts";

const HEAD_BYTES = 512;

/** omp's default-profile agent dir: `PI_CODING_AGENT_DIR` when set (omp honours it), else ~/.omp/agent. */
export const OMP_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");

/**
 * The real omp binary: the first executable `omp` on PATH that is not an oh-my-claude shim. Shims are small
 * scripts carrying MARKER near the top, so only a short prefix of each candidate is read.
 */
export function resolveOmp(pathEnv: string = process.env.PATH ?? ""): string | undefined {
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		const candidate = resolve(dir, "omp");
		if (!isExecutableFile(candidate) || headHasMarker(candidate)) continue;
		return candidate;
	}
	return undefined;
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function headHasMarker(path: string): boolean {
	const buf = Buffer.alloc(HEAD_BYTES);
	let n = 0;
	try {
		const fd = openSync(path, "r");
		try {
			n = readSync(fd, buf, 0, HEAD_BYTES, 0);
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
	return buf.subarray(0, n).toString("utf8").includes(MARKER);
}

/** Validates a `provider/modelId` reference (the shape `omp --model` accepts exactly). */
export function parseModelRef(model: unknown): string | undefined {
	if (model === undefined) return undefined;
	if (typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model)) {
		throw new Error('model must be a "provider/modelId" string');
	}
	return model;
}
