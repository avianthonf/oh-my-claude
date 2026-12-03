import { afterEach, describe, expect, test } from "bun:test";
import { setupHome } from "./helpers.ts";
import { startMock } from "./mock-model.ts";

// Starts no daemon and no omp: only the refusal path of setupHome is exercised.
const saved = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
	if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved;
});

describe("E2E mock guard", () => {
	test("setupHome refuses to start when PI_CODING_AGENT_DIR is not the mock agent dir", async () => {
		startMock();
		process.env.PI_CODING_AGENT_DIR = "/tmp/not-the-mock-agent-dir";
		await expect(setupHome()).rejects.toThrow("refuses to run");
	});
});
