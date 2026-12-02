import { describe, expect, test } from "bun:test";
import { planActionOf } from "../../src/daemon/plan-message.ts";

describe("message while a plan review is pending", () => {
	test("text requests changes with that text as feedback", () => {
		expect(planActionOf({ text: "also add b.txt" }, "c1")).toEqual({
			choice: "refine",
			feedback: "also add b.txt",
			notice: "Claude (chat c1) requested plan changes: also add b.txt",
		});
	});

	test("approve defaults to keep; compact and execute are allowed", () => {
		expect(planActionOf({ approve: true }, "c1")).toEqual({ choice: "keep", notice: "Claude (chat c1) approved the plan (keep)" });
		expect(planActionOf({ approve: true, how: "execute" }, "c1").choice).toBe("execute");
		expect(planActionOf({ approve: true, how: "compact", text: "ignored" }, "c1").choice).toBe("compact");
	});

	test("gated choices and empty messages are refused", () => {
		expect(() => planActionOf({ approve: true, how: "save" }, "c1")).toThrow("answer tool");
		expect(() => planActionOf({ approve: true, how: "reject" }, "c1")).toThrow("answer tool");
		expect(() => planActionOf({ text: "  " }, "c1")).toThrow("approve:true");
		expect(() => planActionOf({ approve: false }, "c1")).toThrow("approve:true");
	});
});
