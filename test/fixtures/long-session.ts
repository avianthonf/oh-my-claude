import type { SessionEvent } from "../../src/protocol.ts";

/** Deterministic filler line of `n` chars; no real session text. */
function line(i: number, n = 150): string {
	const head = `line ${i}: `;
	return head + "abcdefghij".repeat(Math.ceil(n / 10)).slice(0, n - head.length);
}

function bashResult(id: string, items: number): Record<string, unknown> {
	const lines = Array.from({ length: items }, (_, i) => line(i));
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		isError: false,
		content: [{ type: "text", text: lines.slice(0, 20).join("\n") }],
		details: { lines },
	};
}

/**
 * Events shaped like the measured long session 01a23b0d: a ~1.09 MB bash result whose size comes from
 * thousands of short strings, a ~486 KB one, a ~1.8 MB turn_end holding both, and 120 small events.
 */
export function longSessionEvents(): SessionEvent[] {
	const big = bashResult("call-big", 6449);
	const mid = bashResult("call-mid", 2581);
	const small = Array.from({ length: 26 }, (_, i) => ({ role: "assistant", content: [{ type: "text", text: `step ${i}` }] }));
	const evs: SessionEvent[] = [];
	for (let i = 0; i < 60; i++) evs.push({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `note ${i}` }] } } as SessionEvent);
	evs.push({ type: "message_end", message: big } as SessionEvent);
	evs.push({ type: "message_end", message: mid } as SessionEvent);
	evs.push({ type: "turn_end", messages: [big, mid, ...small] } as SessionEvent);
	for (let i = 60; i < 120; i++) evs.push({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `note ${i}` }] } } as SessionEvent);
	return evs;
}
