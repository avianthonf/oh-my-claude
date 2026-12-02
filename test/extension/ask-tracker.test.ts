import { expect, test } from "bun:test";
import { trackAsk } from "../../src/extension/index.ts";

const start = (id: string, toolName: string) => ({ toolCallId: id, toolName, args: {} });

test("remembers an ask start until its end arrives", () => {
	const open = new Map<string, unknown>();
	trackAsk(open, "tool_execution_start", start("a1", "ask"));
	expect([...open.keys()]).toEqual(["a1"]);
	trackAsk(open, "tool_execution_end", { toolCallId: "a1", toolName: "ask" });
	expect(open.size).toBe(0);
});

test("ignores non-ask tools", () => {
	const open = new Map<string, unknown>();
	trackAsk(open, "tool_execution_start", start("b1", "bash"));
	expect(open.size).toBe(0);
});

test("keeps the original start payload for re-announce", () => {
	const open = new Map<string, unknown>();
	const first = start("c1", "ask");
	trackAsk(open, "tool_execution_start", first);
	trackAsk(open, "tool_execution_start", start("c1", "ask"));
	expect(open.get("c1")).toEqual(first);
});

test("ignores events without a string toolCallId", () => {
	const open = new Map<string, unknown>();
	trackAsk(open, "tool_execution_start", { toolName: "ask" });
	trackAsk(open, "tool_execution_start", undefined);
	expect(open.size).toBe(0);
});
