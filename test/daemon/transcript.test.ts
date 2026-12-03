import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastTurnFromTranscript } from "../../src/daemon/transcript.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function transcript(records: unknown[], prefix = ""): string {
	const dir = mkdtempSync(join(tmpdir(), "omc-transcript-"));
	dirs.push(dir);
	const file = join(dir, "s.jsonl");
	writeFileSync(file, prefix + records.map((r) => JSON.stringify(r)).join("\n") + "\n");
	return file;
}

const user = (text: string) => ({ type: "message", timestamp: "2026-12-03T10:00:00Z", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (text: string, stopReason = "stop") => ({
	type: "message",
	timestamp: "2026-12-03T10:00:05Z",
	message: { role: "assistant", stopReason, content: [{ type: "text", text }] },
});

describe("lastTurnFromTranscript", () => {
	test("a chat-prefixed user turn names the chat and returns the reply", () => {
		const file = transcript([user("[Claude · chat c9] hi"), assistant("hello")]);
		expect(lastTurnFromTranscript(file)).toMatchObject({ startedBy: "c9", reply: "hello" });
	});

	test("plain user text means the turn was typed in omp", () => {
		const file = transcript([user("typed here"), assistant("ok")]);
		expect(lastTurnFromTranscript(file)).toMatchObject({ startedBy: "window", reply: "ok" });
	});

	test("a trailing toolUse record is ignored in favour of the last finished reply", () => {
		const file = transcript([user("[Claude · chat c2] go"), assistant("done"), assistant("calling tool", "toolUse")]);
		expect(lastTurnFromTranscript(file)).toMatchObject({ startedBy: "c2", reply: "done" });
	});

	test("a cut first line is skipped", () => {
		const file = transcript([user("[Claude · chat c3] x"), assistant("yes")], '{"type":"mess\n');
		expect(lastTurnFromTranscript(file)).toMatchObject({ startedBy: "c3", reply: "yes" });
	});

	test("no file or no reply is undefined", () => {
		expect(lastTurnFromTranscript(undefined)).toBeUndefined();
		expect(lastTurnFromTranscript(transcript([user("only a question")]))).toBeUndefined();
	});
});
