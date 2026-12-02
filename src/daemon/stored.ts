import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface StoredSession {
	sessionId: string;
	sessionFile: string;
	cwd: string;
	title?: string;
}

const HEADER_BYTES = 16 * 1024;

/** Newest `limit` omp session files under ~/.omp/agent/sessions/<encoded-cwd>/. */
export async function scanStored(limit = 50, root = join(homedir(), ".omp", "agent", "sessions")): Promise<StoredSession[]> {
	const files: { file: string; mtimeMs: number }[] = [];
	let dirs: string[];
	try {
		dirs = readdirSync(root);
	} catch {
		return [];
	}
	for (const d of dirs) {
		const dir = join(root, d);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const n of names) {
			if (!n.endsWith(".jsonl")) continue;
			const file = join(dir, n);
			files.push({ file, mtimeMs: statSync(file).mtimeMs });
		}
	}
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);

	const out: StoredSession[] = [];
	for (const { file } of files) {
		if (out.length >= limit) break;
		const header = await readHeader(file);
		if (header) out.push({ ...header, sessionFile: file });
	}
	return out;
}

export interface StoredPage {
	items: StoredSession[];
	nextCursor?: number;
}

/** One page of stored sessions, newest first, skipping `exclude`. `cursor` is the offset into that filtered list. */
export async function storedPage(opts: { limit: number; cursor: number; exclude?: ReadonlySet<string>; root?: string }): Promise<StoredPage> {
	const end = opts.cursor + opts.limit;
	const scanned = await scanStored(end + 1 + (opts.exclude?.size ?? 0), opts.root);
	const all = scanned.filter((s) => !opts.exclude?.has(s.sessionId));
	const items = all.slice(opts.cursor, end);
	return all.length > end ? { items, nextCursor: end } : { items };
}

async function readHeader(file: string): Promise<{ sessionId: string; cwd: string; title?: string } | null> {
	const head = await Bun.file(file).slice(0, HEADER_BYTES).text();
	let title: string | undefined;
	for (const line of head.split("\n").slice(0, 8)) {
		if (!line.trim()) continue;
		let o: { type?: unknown; id?: unknown; cwd?: unknown; title?: unknown };
		try {
			o = JSON.parse(line);
		} catch {
			continue; // partial trailing line from the header slice
		}
		if (o.type === "title" && typeof o.title === "string") title = o.title;
		if (o.type === "session") {
			if (typeof o.id !== "string" || typeof o.cwd !== "string") return null;
			return { sessionId: o.id, cwd: o.cwd, title: title ?? (typeof o.title === "string" ? o.title : undefined) };
		}
	}
	return null;
}
