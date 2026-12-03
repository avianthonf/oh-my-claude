import { describe, expect, test } from "bun:test";
import { EventRing, pageEvents, summarize } from "../../src/daemon/ring.ts";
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

describe("events paging", () => {
	test("a 2 MB turn_end is field-capped in detail=full and flagged truncated", () => {
		const ring = new EventRing();
		ring.push({ type: "turn_end", message: { role: "assistant", content: big } } as SessionEvent);
		ring.push({ type: "busy", busy: true } as SessionEvent);
		ring.push({ type: "busy", busy: false } as SessionEvent);
		const page = pageEvents(ring.since(0), true);
		const first = page.events[0] as { seq: number; at: string; ev: SessionEvent & { truncated?: boolean } };
		expect(first.ev.truncated).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(100_000);
		expect(JSON.stringify(first.ev)).toContain("…[truncated 191808 chars]");
		expect(page.cursor).toBe(ring.latest);
		expect(page.more).toBe(false);
		expect(page.events.map((e) => e.seq)).toEqual([1, 2, 3]);
	});

	test("50 events of 5 KB page under budget and continue from the cursor without gaps", () => {
		const ring = new EventRing();
		const text = "y".repeat(5_000);
		for (let i = 0; i < 50; i++) ring.push({ type: "message_end", message: { role: "user", content: `${i}:${text}` } } as SessionEvent);
		const seen: number[] = [];
		let cursor = 0;
		let pages = 0;
		for (;;) {
			const page = pageEvents(ring.since(cursor), true);
			expect(Buffer.byteLength(JSON.stringify(page.events))).toBeLessThanOrEqual(100_000);
			seen.push(...page.events.map((e) => e.seq));
			pages++;
			if (page.cursor !== undefined) cursor = page.cursor;
			if (!page.more) break;
			expect(page.more).toBe(true);
		}
		expect(pages).toBeGreaterThan(1);
		expect(seen).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
	});

	test("summary-dropped events advance the cursor but are not returned", () => {
		const ring = new EventRing();
		ring.push({ type: "turn_end", message: {} } as SessionEvent);
		const page = pageEvents(ring.since(0), false);
		expect(page.events).toEqual([]);
		expect(page.cursor).toBe(1);
		expect(page.more).toBe(false);
	});
});
