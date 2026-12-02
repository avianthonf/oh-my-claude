import { expect, test } from "bun:test";
import { endsTurn } from "../../src/extension/index.ts";

test("agent_end clears busy unless it is marked non-terminal", () => {
	expect(endsTurn({})).toBe(true);
	expect(endsTurn({ isTerminal: true })).toBe(true);
	expect(endsTurn({ isTerminal: false })).toBe(false);
	expect(endsTurn(undefined)).toBe(true);
});
