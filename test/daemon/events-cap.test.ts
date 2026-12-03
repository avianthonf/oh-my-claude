import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { Daemon } from "../../src/daemon/state.ts";
import { PROTOCOL_VERSION, paths } from "../../src/protocol.ts";
import { longSessionEvents } from "../fixtures/long-session.ts";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

interface Page {
	cursor: number;
	more: boolean;
	events: { seq: number; ev: { type: string; truncated?: boolean } }[];
}

test("every detail=full events result stays within 100 KB, even for multi-MB events", async () => {
	const root = mkdtempSync("/tmp/omc-");
	roots.push(root);
	const layout = paths(root);
	mkdirSync(layout.root, { recursive: true });
	const daemon = new Daemon(layout, 60_000);
	daemon.attachExt({ t: "hello", proto: PROTOCOL_VERSION, pid: process.pid, sessionId: "long", cwd: "/", reach: {} }, { send() {} });
	const evs = longSessionEvents();
	evs.forEach((ev, i) => daemon.onExtFrame("long", { t: "evt", seq: i + 1, ev }));
	const raw = evs.reduce((n, ev) => n + Buffer.byteLength(JSON.stringify(ev)), 0);
	expect(raw).toBeGreaterThan(2_500_000);

	const seen: number[] = [];
	const truncatedTypes: string[] = [];
	let cursor = 0;
	for (let i = 0; i < 200; i++) {
		const envelope = await daemon.handle({ t: "call", id: String(i), chat: "c", op: "events", args: { sessionId: "long", cursor, detail: "full" } });
		expect(envelope.ok).toBe(true);
		// Same serialization as src/mcp/tools.ts registerTools.
		const text = `events: ok\n${JSON.stringify(envelope)}`;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(100_000);
		const page = envelope.data as Page;
		for (const e of page.events) {
			seen.push(e.seq);
			if (e.ev.truncated) truncatedTypes.push(`${e.seq}:${e.ev.type}`);
		}
		cursor = page.cursor;
		if (!page.more) break;
	}
	expect(seen).toEqual(evs.map((_, i) => i + 1));
	expect(truncatedTypes).toEqual(["61:message_end", "62:message_end", "63:turn_end"]);
	await daemon.shutdown();
});
