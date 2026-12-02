import { describe, expect, test } from "bun:test";
import { leaseFree } from "../../src/daemon/lease.ts";

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

describe("leaseFree fails closed", () => {
	test("empty held and unknown lists mean free (omp 19.3.0 shape)", () => {
		expect(leaseFree(ok('{"held":[],"unknown":[]}'))).toBe(true);
	});
	test("any held or unknown id means not free", () => {
		expect(leaseFree(ok('{"held":["abc"],"unknown":[]}'))).toBe(false);
		expect(leaseFree(ok('{"held":[],"unknown":["abc"]}'))).toBe(false);
	});
	test("non-zero exit is not free even with a clean body", () => {
		expect(leaseFree({ code: 1, stdout: '{"held":[],"unknown":[]}', stderr: "boom" })).toBe(false);
	});
	test("unparsable output is not free", () => {
		expect(leaseFree(ok("not json"))).toBe(false);
		expect(leaseFree(ok(""))).toBe(false);
	});
	test("unexpected shapes are not free (no held/leased guessing)", () => {
		expect(leaseFree(ok('{"leased":false}'))).toBe(false);
		expect(leaseFree(ok('{"held":true,"unknown":[]}'))).toBe(false);
		expect(leaseFree(ok('{"held":[]}'))).toBe(false);
		expect(leaseFree(ok("[]"))).toBe(false);
		expect(leaseFree(ok("null"))).toBe(false);
	});
});
