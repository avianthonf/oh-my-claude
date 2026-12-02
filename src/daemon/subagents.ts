import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import type { SubagentObs } from "./run-state.ts";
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
		.map((n) => ({ agentId: basename(n, ".jsonl"), path: join(dir, n) }))
		.filter((f) => readRange(f.path, 0, 4096).includes('"parentSession"'));
}

/** Bytes [from, from+len) of a file as text; empty when unreadable. */
function readRange(path: string, from: number, len: number): string {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(len);
		const n = readSync(fd, buf, 0, len, from);
		return buf.subarray(0, n).toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const TAIL_BYTES = 64 * 1024;

/** Size and growth time last seen per transcript path, kept by the caller between scans. */
export type ScanMemo = Map<string, { size: number; grewAt: number }>;

/**
 * One look at every subagent transcript: whether it ended (`session_exit`), whether its last record is a
 * finished assistant turn (a parked subagent), and when it last grew. A file seen for the first time counts
 * as grown at its mtime.
 */
export function scanSubagents(sessionFile: string | undefined, memo: ScanMemo, now: number): SubagentObs[] {
	const out: SubagentObs[] = [];
	for (const f of listSubagents(sessionFile)) {
		let size: number;
		let mtime: number;
		try {
			const st = statSync(f.path);
			size = st.size;
			mtime = st.mtimeMs;
		} catch {
			continue;
		}
		const prev = memo.get(f.path);
		const grewAt = !prev ? mtime : prev.size !== size ? now : prev.grewAt;
		memo.set(f.path, { size, grewAt });
		const records = readRange(f.path, Math.max(0, size - TAIL_BYTES), TAIL_BYTES)
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)
			.flatMap((l) => {
				try {
					return [JSON.parse(l) as { type?: string; customType?: string; timestamp?: string; message?: { role?: string; stopReason?: string } }];
				} catch {
					return [];
				}
			});
		const last = records.at(-1);
		const lastAssistant = records.findLast((r) => r.type === "message" && r.message?.role === "assistant");
		const exited = last?.type === "custom" && last.customType === "session_exit";
		const terminal = last?.type === "message" && last.message?.role === "assistant" && last.message.stopReason !== "toolUse";
		const ended = lastAssistant?.timestamp ? Date.parse(lastAssistant.timestamp) : Number.NaN;
		const terminalAt = (exited || terminal) && Number.isFinite(ended) ? ended : undefined;
		out.push({ agentId: f.agentId, exited, terminal, stopReason: lastAssistant?.message?.stopReason, grewAt, ...(terminalAt !== undefined ? { terminalAt } : {}) });
	}
	return out;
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
