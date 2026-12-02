import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storedPage } from "../../src/daemon/stored.ts";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** `count` stored sessions s0..s(count-1); higher index is newer. */
function fixture(count: number): string {
	const root = mkdtempSync(join(tmpdir(), "omc-stored-"));
	roots.push(root);
	const dir = join(root, "-tmp-proj");
	mkdirSync(dir, { recursive: true });
	for (let i = 0; i < count; i++) {
		const file = join(dir, `${i}.jsonl`);
		writeFileSync(file, `${JSON.stringify({ type: "session", id: `s${i}`, cwd: "/tmp/proj" })}\n`);
		const when = new Date(2026, 0, 1, 0, 0, i);
		utimesSync(file, when, when);
	}
	return root;
}

describe("storedPage", () => {
	test("pages newest first and reports nextCursor until exhausted", async () => {
		const root = fixture(25);
		const first = await storedPage({ limit: 10, cursor: 0, root });
		expect(first.items.map((s) => s.sessionId)).toEqual(Array.from({ length: 10 }, (_, k) => `s${24 - k}`));
		expect(first.nextCursor).toBe(10);

		const second = await storedPage({ limit: 10, cursor: 10, root });
		expect(second.items[0]?.sessionId).toBe("s14");
		expect(second.nextCursor).toBe(20);

		const last = await storedPage({ limit: 10, cursor: 20, root });
		expect(last.items.map((s) => s.sessionId)).toEqual(["s4", "s3", "s2", "s1", "s0"]);
		expect(last.nextCursor).toBeUndefined();
	});

	test("excluded live sessions are skipped without shrinking the page", async () => {
		const root = fixture(13);
		const page = await storedPage({ limit: 10, cursor: 0, root, exclude: new Set(["s12", "s11"]) });
		expect(page.items.map((s) => s.sessionId)[0]).toBe("s10");
		expect(page.items.length).toBe(10);
		expect(page.nextCursor).toBe(10);
	});
});
