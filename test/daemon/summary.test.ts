import { describe, expect, test } from "bun:test";
import { EventRing, summarize } from "../../src/daemon/ring.ts";
import type { SessionEvent } from "../../src/protocol.ts";

const big = "x".repeat(200_000);

describe("events detail=summary", () => {
	test("a large turn summarizes under 4 KB and drops turn/agent end bodies and custom messages", () => {
		const ring = new EventRing();
		const events = [
			{ type: "message_end", message: { role: "user", content: [{ type: "text", text: big }] } },
			{ type: "message_update", message: { role: "assistant", content: big } },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: big },
						{ type: "toolCall", name: "bash", arguments: { i: "run tests", command: big } },
					],
				},
			},
			{ type: "tool_execution_start", toolName: "bash", args: { i: "run tests", command: big } },
			{ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: big }] } },
			{ type: "message_end", message: { role: "toolResult", content: big } },
			{ type: "message_end", message: { role: "custom", content: big } },
			{ type: "plan_review_requested", reviewId: "r1", planPath: "/plan.md", planContent: big, choices: [] },
			{ type: "busy", busy: true },
			{ type: "turn_end", message: { role: "assistant", content: big }, toolResults: [{ content: big }] },
			{ type: "agent_end", messages: [{ role: "assistant", content: big }] },
		] as SessionEvent[];
		for (const ev of events) ring.push(ev);

		const out = ring.since(0).flatMap((e) => {
			const s = summarize(e.ev);
			return s ? [s] : [];
		});

		expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(4096);
		expect(out.map((e) => e.type)).toEqual([
			"message_end",
			"message_end",
			"tool_execution_start",
			"tool_execution_end",
			"plan_review_requested",
			"busy",
		]);
		expect(JSON.stringify(out)).not.toContain("x".repeat(1001));
	});
});
