import { closeSync, openSync, readSync, statSync } from "node:fs";

/** Bytes [from, from+len) of a file as text; empty when unreadable. */
export function readRange(path: string, from: number, len: number): string {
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

export const TAIL_BYTES = 64 * 1024;
/** How far back from the end of a transcript `lastTurnFromTranscript` looks. */
const REPLY_TAIL_BYTES = 256 * 1024;

interface Rec {
	type?: string;
	timestamp?: string;
	message?: { role?: string; stopReason?: string; content?: unknown };
}

/** Text of a message's content: a plain string, or the joined text parts. */
function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) => {
			const o = p as { type?: unknown; text?: unknown } | null;
			return o?.type === "text" && typeof o.text === "string" ? o.text : "";
		})
		.join("");
}

const CHAT_PREFIX = /^\[Claude · chat ([^\]]+)\] /;

/**
 * The last finished assistant reply in an omp session transcript, and who started its turn: the chat named by
 * the `[Claude · chat X]` prefix of the user message before it, or `window` when typed in omp.
 */
export function lastTurnFromTranscript(sessionFile: string | undefined): { startedBy: string; reply: string; at: number } | undefined {
	if (!sessionFile) return undefined;
	let size: number;
	try {
		size = statSync(sessionFile).size;
	} catch {
		return undefined;
	}
	// The first line may be cut mid-record; unparsable lines are skipped.
	const recs: Rec[] = [];
	for (const line of readRange(sessionFile, Math.max(0, size - REPLY_TAIL_BYTES), REPLY_TAIL_BYTES).split("\n")) {
		try {
			recs.push(JSON.parse(line) as Rec);
		} catch {}
	}
	const idx = recs.findLastIndex((r) => r.type === "message" && r.message?.role === "assistant" && r.message.stopReason !== "toolUse");
	if (idx < 0) return undefined;
	const reply = textOfContent(recs[idx]?.message?.content);
	if (!reply) return undefined;
	const user = recs.slice(0, idx).findLast((r) => r.type === "message" && r.message?.role === "user");
	const m = user ? CHAT_PREFIX.exec(textOfContent(user.message?.content)) : null;
	const at = Date.parse(recs[idx]?.timestamp ?? "");
	return { startedBy: m?.[1] ?? "window", reply, at: Number.isNaN(at) ? 0 : at };
}
