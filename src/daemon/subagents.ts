import { readdirSync } from "node:fs";
import { basename, join } from "node:path";

export interface SubagentFile {
	agentId: string;
	path: string;
}

/** Reads are capped so one call cannot pull an unbounded transcript into a frame. */
const READ_CAP = 4 * 1024 * 1024;

/** `<session>.jsonl` keeps its subagent transcripts in `<session>/`, as `<AgentId>.jsonl` (nested ok). */
export function artifactDir(sessionFile: string): string {
	return sessionFile.replace(/\.jsonl$/, "");
}

export function listSubagents(sessionFile: string | undefined): SubagentFile[] {
	if (!sessionFile) return [];
	const dir = artifactDir(sessionFile);
	let names: string[];
	try {
		names = readdirSync(dir, { recursive: true, encoding: "utf8" });
	} catch {
		return [];
	}
	return names
		.filter((n) => n.endsWith(".jsonl"))
		.map((n) => ({ agentId: basename(n, ".jsonl"), path: join(dir, n) }));
}

/**
 * Reads a subagent transcript from `fromByte`. The window ends on a line boundary, so a JSONL record
 * is never split; `nextByte` is where the next read resumes.
 */
export async function readSubagent(sessionFile: string | undefined, agentId: string, fromByte = 0) {
	const f = listSubagents(sessionFile).find((x) => x.agentId === agentId);
	if (!f) throw new Error(`no subagent transcript ${agentId}`);
	const file = Bun.file(f.path);
	const size = file.size;
	const from = Math.min(Math.max(0, Math.floor(fromByte)), size);
	const end = Math.min(size, from + READ_CAP);
	const bytes = Buffer.from(await file.slice(from, end).arrayBuffer());
	let cut = bytes.length;
	if (end < size) {
		const nl = bytes.lastIndexOf(0x0a);
		cut = nl >= 0 ? nl + 1 : bytes.length;
	}
	return {
		agentId,
		path: f.path,
		fromByte: from,
		nextByte: from + cut,
		eof: from + cut >= size,
		content: bytes.subarray(0, cut).toString("utf8"),
	};
}
