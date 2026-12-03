import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionEntries } from "../../src/extension/commands.ts";

const SLOT = 256;

/** The physical title slot: a JSON line padded with spaces to 256 bytes including its newline. */
const titleSlot = (title: string): string => {
	const body = JSON.stringify({ type: "title", title });
	return body.padEnd(SLOT - 1, " ") + "\n";
};

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const freshFile = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "omc-session-"));
	dirs.push(dir);
	return join(dir, "session.jsonl");
};

test("skips the 256-byte title slot and returns logical entries", async () => {
	const file = freshFile();
	writeFileSync(file, titleSlot("hello") + line({ type: "session", id: "s1" }) + line({ type: "message", id: "m1" }));
	const entries = await readSessionEntries(file);
	expect(entries).toEqual([
		{ type: "session", id: "s1" },
		{ type: "message", id: "m1" },
	]);
});

test("reads only appended bytes on each poll", async () => {
	const file = freshFile();
	writeFileSync(file, titleSlot("t") + line({ type: "session", id: "s1" }));
	expect(await readSessionEntries(file)).toHaveLength(1);
	appendFileSync(file, line({ type: "message", id: "m1" }));
	const entries = await readSessionEntries(file);
	expect(entries.map((e) => (e as { id: string }).id)).toEqual(["s1", "m1"]);
});

test("holds a partial trailing line until its newline arrives", async () => {
	const file = freshFile();
	writeFileSync(file, titleSlot("t") + line({ type: "session", id: "s1" }) + '{"type":"message","id":"m');
	expect(await readSessionEntries(file)).toHaveLength(1);
	appendFileSync(file, 'x"}\n');
	const entries = await readSessionEntries(file);
	expect(entries.map((e) => (e as { id: string }).id)).toEqual(["s1", "mx"]);
});

test("resets the cursor when the file shrinks", async () => {
	const file = freshFile();
	writeFileSync(file, titleSlot("t") + line({ type: "session", id: "old-session" }) + line({ type: "message", id: "old" }));
	expect(await readSessionEntries(file)).toHaveLength(2);
	writeFileSync(file, titleSlot("t") + line({ type: "session", id: "new" }));
	truncateSync(file, SLOT + 5);
	writeFileSync(file, titleSlot("t") + line({ type: "session", id: "new" }));
	const entries = await readSessionEntries(file);
	expect(entries).toEqual([{ type: "session", id: "new" }]);
});
