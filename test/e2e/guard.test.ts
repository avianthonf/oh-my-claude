import { afterEach, describe, expect, test } from "bun:test";
import { setupHome } from "./helpers.ts";
import { startMock, stopMock } from "./mock-model.ts";

// Starts no daemon and no omp: only the refusal path of setupHome is exercised.
// The env is left pointing at a bogus dir, so the mock goes too: the next startMock re-points the env.
afterEach(() => stopMock());

describe("E2E mock guard", () => {
	test("setupHome refuses to start when PI_CODING_AGENT_DIR is not the mock agent dir", async () => {
		startMock();
		process.env.PI_CODING_AGENT_DIR = "/tmp/not-the-mock-agent-dir";
		await expect(setupHome()).rejects.toThrow("refuses to run");
	});
});
