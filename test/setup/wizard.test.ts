import { expect, test } from "bun:test";
import { type SetupIo, type SetupStep, runSetup } from "../../src/setup/wizard.ts";

function io(answers: boolean[] = [], interactive = true) {
	const lines: string[] = [];
	const asked: string[] = [];
	const value: SetupIo = {
		print: (l) => lines.push(l),
		interactive,
		async ask(q) {
			asked.push(q);
			return answers.shift() ?? false;
		},
	};
	return { value, lines, asked };
}

/** A step that writes `state.value = true` after confirming, and is done once it is true. */
function flagStep(state: { value: boolean }, required = false): SetupStep {
	return {
		id: "flag",
		title: "Set the flag",
		required,
		isDone: async () => (state.value ? "flag is set" : null),
		async run(ctx) {
			if (!(await ctx.confirm("Set the flag?", true))) return { status: "skipped", reason: "declined" };
			if (!ctx.dryRun) state.value = true;
			ctx.changed("set the flag");
			return { status: "done" };
		},
	};
}

test("a second run skips a finished step and changes nothing", async () => {
	const state = { value: false };
	const first = await runSetup([flagStep(state)], io([true]).value, { yes: false, dryRun: false });
	expect(first.changes).toEqual(["set the flag"]);
	const t = io();
	const second = await runSetup([flagStep(state)], t.value, { yes: false, dryRun: false });
	expect(second.changes).toEqual([]);
	expect(second.results[0]?.status).toBe("already");
	expect(t.asked).toEqual([]);
});

test("declining a prompt changes nothing", async () => {
	const state = { value: false };
	const r = await runSetup([flagStep(state)], io([false]).value, { yes: false, dryRun: false });
	expect(state.value).toBe(false);
	expect(r.changes).toEqual([]);
	expect(r.results[0]?.status).toBe("skipped");
});

test("--yes approves without asking but prints the question and the change", async () => {
	const state = { value: false };
	const t = io();
	const r = await runSetup([flagStep(state)], t.value, { yes: true, dryRun: false });
	expect(state.value).toBe(true);
	expect(t.asked).toEqual([]);
	expect(t.lines).toContain("Set the flag? yes (--yes)");
	expect(t.lines).toContain("changed: set the flag");
	expect(r.changes).toEqual(["set the flag"]);
});

test("a non-interactive run without --yes declines instead of hanging", async () => {
	const state = { value: false };
	const t = io([true], false);
	await runSetup([flagStep(state)], t.value, { yes: false, dryRun: false });
	expect(state.value).toBe(false);
	expect(t.asked).toEqual([]);
});

test("--dry-run never approves, even with --yes", async () => {
	const state = { value: false };
	await runSetup([flagStep(state)], io([true]).value, { yes: true, dryRun: true });
	expect(state.value).toBe(false);
});

test("a failed required step stops the wizard with exit code 1", async () => {
	const ran: string[] = [];
	const fail: SetupStep = {
		id: "a",
		title: "A",
		required: true,
		isDone: async () => null,
		run: async () => ({ status: "failed", message: "boom" }),
	};
	const next: SetupStep = { id: "b", title: "B", isDone: async () => null, run: async () => (ran.push("b"), { status: "done" }) };
	const r = await runSetup([fail, next], io().value, { yes: false, dryRun: false });
	expect(r.exitCode).toBe(1);
	expect(ran).toEqual([]);
});
