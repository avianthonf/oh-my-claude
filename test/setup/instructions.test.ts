import { expect, test } from "bun:test";
import { TOOL_NAMES } from "../../src/mcp/tools.ts";
import { claudeAiStep, claudeCodeStep } from "../../src/setup/instructions.ts";
import type { SetupContext } from "../../src/setup/wizard.ts";

function ctxWith(lines: string[]): SetupContext {
	return {
		yes: false,
		dryRun: false,
		print: (l) => lines.push(l),
		confirm: async () => false,
		changed: () => {},
	};
}

function statusReply(sidecar: Record<string, unknown>) {
	return async (action: string) => {
		expect(action).toBe("status");
		return { enabled: true, hostname: "oh-my-claude", allow: [], allowMode: "enforce", sidecar };
	};
}

test("claude.ai step prints the connector URL and the exact form choices", async () => {
	const lines: string[] = [];
	const step = claudeAiStep({ call: statusReply({ state: "ready", url: "https://oh-my-claude.example.ts.net" }) });
	const out = await step.run(ctxWith(lines));
	expect(out.status).toBe("done");
	const text = lines.join("\n");
	expect(text).toContain("https://oh-my-claude.example.ts.net/mcp");
	expect(text).toContain("Register automatically");
	expect(text).toMatch(/do NOT choose the recommended "Use Claude's published identity"/);
	expect(text).toContain("Sign in now");
	expect(text).toContain("Streamable HTTP");
	expect(text).toContain("Add custom connector");
});

test("claude.ai step asks to finish the remote step when the sidecar is not ready", async () => {
	const lines: string[] = [];
	const step = claudeAiStep({ call: statusReply({ state: "needs_login", authURL: "https://login.example" }) });
	const out = await step.run(ctxWith(lines));
	expect(out.status).toBe("skipped");
	expect(out.status === "skipped" && out.reason).toContain("finish the remote step first");
	expect(lines).toEqual([]);
});

test("claude.ai step fails when the daemon status call throws", async () => {
	const step = claudeAiStep({
		call: async () => {
			throw new Error("daemon down");
		},
	});
	const out = await step.run(ctxWith([]));
	expect(out.status).toBe("failed");
});

test("every registered tool appears in exactly one approval tier", async () => {
	const lines: string[] = [];
	await claudeAiStep({ call: statusReply({ state: "ready", url: "https://x.ts.net" }) }).run(ctxWith(lines));
	const always = lines.find(l => l.includes("Always allow:")) ?? "";
	const needs = lines.find(l => l.includes("Needs approval:")) ?? "";
	const alwaysTools = always.split(":")[1]?.split(",").map(s => s.trim()) ?? [];
	const needsTools = needs.split(":")[1]?.split(",").map(s => s.trim()) ?? [];
	expect(alwaysTools.sort()).toEqual(["message", "sessions", "status"]);
	for (const tool of TOOL_NAMES) {
		const count = Number(alwaysTools.includes(tool)) + Number(needsTools.includes(tool));
		expect(count).toBe(1);
	}
	expect(alwaysTools.length + needsTools.length).toBe(TOOL_NAMES.length);
});

test("claude code step prints the same-machine add command and the other-machine form", async () => {
	const lines: string[] = [];
	const out = await claudeCodeStep().run(ctxWith(lines));
	expect(out.status).toBe("done");
	const text = lines.join("\n");
	expect(text).toContain("claude mcp add oh-my-claude -- oh-my-claude mcp");
	expect(text).toContain("claude mcp add oh-my-claude -e OMC_TOKEN=<token> -- oh-my-claude mcp --remote oh-my-claude");
	expect(text).toContain("~/.omp/oh-my-claude/remote.json");
	expect(text).not.toContain("bunx");
	expect(text).toContain("oh-my-claude remote token");
	expect(text).toContain('"mcp__oh-my-claude__sessions"');
	expect(text).toContain('"mcp__oh-my-claude__status"');
	expect(text).not.toContain("mcp__oh-my-claude__exec");
});
