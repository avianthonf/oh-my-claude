import { expect, test } from "bun:test";
import { EvtQueue } from "../../src/extension/evt-queue.ts";

test("drains queued items in order and resets", () => {
	const q = new EvtQueue<number>(3);
	q.push(1);
	q.push(2);
	expect(q.drain()).toEqual({ items: [1, 2], dropped: 0 });
	expect(q.drain()).toEqual({ items: [], dropped: 0 });
});

test("drops the oldest item past the bound and counts it", () => {
	const q = new EvtQueue<number>(2);
	q.push(1);
	q.push(2);
	q.push(3);
	q.push(4);
	expect(q.drain()).toEqual({ items: [3, 4], dropped: 2 });
});
