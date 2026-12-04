import { expect, test } from "bun:test";
import type { RemoteCall, RemoteStatus } from "../../src/remote-cli/commands.ts";
import { ACL_ADMIN_URL, FUNNEL_ACL_SNIPPET } from "../../src/remote-cli/fixes.ts";
import { pairStep, remoteStep } from "../../src/setup/remote.ts";
import { type SetupIo, makeContext } from "../../src/setup/wizard.ts";

function st(sidecar: RemoteStatus["sidecar"], enabled = true, connectors?: number): RemoteStatus {
	return { enabled, hostname: "oh-my-claude", allow: [], allowMode: "enforce", sidecar, connectors };
}

/** Fake daemon: each status/enable call returns the next queued status (the last one repeats); `extra` answers other actions. */
function fakeDaemon(queue: RemoteStatus[], extra: Record<string, unknown> = {}) {
	const calls: string[] = [];
	let i = 0;
	const call: RemoteCall = async (action) => {
		calls.push(action);
		if (action in extra) return extra[action];
		const s = queue[Math.min(i, queue.length - 1)]!;
		i += 1;
		return s;
	};
	return { call, calls };
}

function ctx(opts: { yes?: boolean; dryRun?: boolean; answer?: boolean } = {}) {
	const lines: string[] = [];
	const changes: string[] = [];
	const io: SetupIo = { print: (l) => lines.push(l), interactive: true, ask: async () => opts.answer ?? false };
	return { ctx: makeContext(io, { yes: opts.yes ?? true, dryRun: opts.dryRun ?? false }, changes), lines, changes };
}

const sleep = async () => {};

test("remote: ready sidecar is skipped and the reason carries the connector URL", async () => {
	const { call } = fakeDaemon([st({ state: "ready", url: "https://h.ts.net/" })]);
	const reason = await remoteStep({ call, sleep }).isDone(ctx().ctx);
	expect(reason).toContain("https://h.ts.net/mcp");
});

test("remote: disabled is not done", async () => {
	const { call } = fakeDaemon([st({ state: "stopped" }, false)]);
	expect(await remoteStep({ call, sleep }).isDone(ctx().ctx)).toBeNull();
});

test("remote: needs_login then ready prints the sign-in URL before the connector URL", async () => {
	const { call, calls } = fakeDaemon([
		st({ state: "stopped" }, false),
		st({ state: "needs_login", authURL: "https://login.tailscale.com/a/xyz" }),
		st({ state: "ready", url: "https://h.ts.net" }),
	]);
	const { ctx: c, lines, changes } = ctx();
	const out = await remoteStep({ call, sleep }).run(c);
	expect(out).toEqual({ status: "done" });
	expect(calls).toEqual(["status", "enable", "status"]);
	const signIn = lines.findIndex((l) => l === "sign in: https://login.tailscale.com/a/xyz");
	const ready = lines.findIndex((l) => l === "ready: connector URL https://h.ts.net/mcp");
	expect(signIn).toBeGreaterThanOrEqual(0);
	expect(ready).toBeGreaterThan(signIn);
	expect(changes).toEqual(["enabled remote access through Tailscale Funnel"]);
});

test("remote: funnel_not_allowed prints the ACL snippet and fails with the admin-console message", async () => {
	const { call } = fakeDaemon([
		st({ state: "stopped" }, false),
		st({ state: "error", error: { code: "funnel_not_allowed", message: "no funnel" } }),
	]);
	const { ctx: c, lines } = ctx();
	const out = await remoteStep({ call, sleep }).run(c);
	expect(out).toEqual({
		status: "failed",
		message: "fix the above in the Tailscale admin console, then rerun oh-my-claude setup",
	});
	expect(lines.join("\n")).toContain(ACL_ADMIN_URL);
	expect(lines.join("\n")).toContain(FUNNEL_ACL_SNIPPET);
});

test("remote: declining the confirmation does not enable", async () => {
	const { call, calls } = fakeDaemon([st({ state: "stopped" }, false)]);
	const { ctx: c } = ctx({ yes: false, answer: false });
	const out = await remoteStep({ call, sleep }).run(c);
	expect(out.status).toBe("skipped");
	expect(calls).toEqual(["status"]);
});

test("remote: dry run changes nothing", async () => {
	const { call, calls } = fakeDaemon([st({ state: "stopped" }, true)]);
	const out = await remoteStep({ call, sleep }).run(ctx({ dryRun: true }).ctx);
	expect(out.status).toBe("skipped");
	expect(calls).toEqual(["status"]);
});

test("pair: prints the code and expiry and records the change", async () => {
	const { call, calls } = fakeDaemon([st({ state: "ready", url: "https://h.ts.net" }, true, 0)], {
		pair: { code: "amber-anchor-apple-arrow-aspen-atlas", expiresAt: "2026-12-04T10:00:00.000Z" },
	});
	const { ctx: c, lines, changes } = ctx();
	const out = await pairStep({ call }).run(c);
	expect(out).toEqual({ status: "done" });
	expect(calls).toEqual(["pair"]);
	expect(lines).toContain("pairing code: amber-anchor-apple-arrow-aspen-atlas");
	expect(lines.join("\n")).toContain("expires: 2026-12-04T10:00:00.000Z");
	expect(changes).toEqual(["created a one-time pairing code"]);
});

test("pair: an authorized connector skips the step", async () => {
	const { call } = fakeDaemon([st({ state: "ready", url: "https://h.ts.net" }, true, 1)]);
	expect(await pairStep({ call }).isDone(ctx().ctx)).toBe("1 claude.ai connector(s) already authorized");
});

test("pair: no authorized connector is not done", async () => {
	const { call } = fakeDaemon([st({ state: "ready", url: "https://h.ts.net" }, true, 0)]);
	expect(await pairStep({ call }).isDone(ctx().ctx)).toBeNull();
});
