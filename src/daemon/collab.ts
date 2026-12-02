import { run } from "./exec.ts";

export interface CollabLink {
	instanceId: string;
	link: unknown;
}

/**
 * Finds the collab host instance that owns a session (by pid or session id) and links to it.
 * `view` adds `--view`; otherwise the link is control-capable. `omp` is the resolved real binary.
 */
export async function collabLink(
	omp: string,
	want: { pid?: number; sessionId: string; view: boolean },
): Promise<CollabLink> {
	const list = await run([omp, "collab", "list", "--json"]);
	if (list.code !== 0) throw new Error(`omp collab list failed: ${list.stderr.trim()}`);
	const instanceId = findInstance(JSON.parse(list.stdout), want);
	if (!instanceId) {
		throw new Error(
			'no collab host owns this session. Enable collab.autoStart in omp settings, or run "/collab" in the session window, then retry.',
		);
	}
	const r = await run([omp, "collab", "link", instanceId, ...(want.view ? ["--view"] : []), "--json"]);
	if (r.code !== 0) throw new Error(`omp collab link failed: ${r.stderr.trim()}`);
	return { instanceId, link: JSON.parse(r.stdout) };
}

/** Depth-first search for an entry carrying the session's pid or id together with an `instanceId`. */
export function findInstance(node: unknown, want: { pid?: number; sessionId: string }): string | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = findInstance(child, want);
			if (found) return found;
		}
		return undefined;
	}
	if (!node || typeof node !== "object") return undefined;
	const o = node as Record<string, unknown>;
	const owns = (want.pid !== undefined && o.pid === want.pid) || o.sessionId === want.sessionId;
	if (owns && typeof o.instanceId === "string") return o.instanceId;
	for (const value of Object.values(o)) {
		const found = findInstance(value, want);
		if (found) return found;
	}
	return undefined;
}
