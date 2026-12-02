import { expect, test } from "bun:test";
import { ACL_ADMIN_URL, DNS_ADMIN_URL, connectorURL, fixLinesFor } from "../../src/remote-cli/fixes.ts";
import { type RemoteStatus, isCidr, runRemote, setup } from "../../src/remote-cli/commands.ts";

function status(sidecar: RemoteStatus["sidecar"]): RemoteStatus {
	return { enabled: true, hostname: "oh-my-claude", allow: ["160.79.104.0/21"], allowMode: "enforce", sidecar };
}

/** Fake daemon: returns the queued statuses in order (last one repeats). */
function fakeCall(queue: RemoteStatus[]) {
	const calls: string[] = [];
	const call = async (action: string) => {
		calls.push(action);
		return queue.length > 1 ? queue.shift()! : queue[0]!;
	};
	return { call, calls };
}

test("https_disabled prints the DNS admin fix link", () => {
	const lines = fixLinesFor({ code: "https_disabled", message: "x" });
	expect(lines.join("\n")).toContain(DNS_ADMIN_URL);
});

test("funnel_not_allowed prints the ACL link and the nodeAttrs snippet", () => {
	const text = fixLinesFor({ code: "funnel_not_allowed", message: "x" }).join("\n");
	expect(text).toContain(ACL_ADMIN_URL);
	expect(text).toContain('"attr": ["funnel"]');
});

test("setup prints the fix link for an error code and returns 1", async () => {
	const out: string[] = [];
	const { call } = fakeCall([status({ state: "error", error: { code: "funnel_not_allowed", message: "no funnel" } })]);
	const code = await setup({
		call,
		print: (l) => out.push(l),
		root: "/tmp/unused",
		version: "0.1.0",
		env: { OMC_TSNET_BIN: "/dev/null" },
		sleep: async () => {},
	});
	expect(code).toBe(1);
	expect(out.join("\n")).toContain(ACL_ADMIN_URL);
});

test("setup prints login URL, then the connector URL on ready", async () => {
	const out: string[] = [];
	const { call, calls } = fakeCall([
		status({ state: "needs_login", authURL: "https://login.example/a" }),
		status({ state: "ready", url: "https://oh-my-claude.tail1.ts.net", tailnetAddr: "oh-my-claude:7443" }),
	]);
	const code = await setup({
		call,
		print: (l) => out.push(l),
		root: "/tmp/unused",
		version: "0.1.0",
		env: { OMC_TSNET_BIN: "/dev/null" },
		sleep: async () => {},
	});
	expect(code).toBe(0);
	expect(calls).toEqual(["enable", "status"]);
	expect(out).toContain("sign in: https://login.example/a");
	expect(out.join("\n")).toContain("https://oh-my-claude.tail1.ts.net/mcp");
});

test("setup prints the sign-in URL once across repeated polls", async () => {
	const out: string[] = [];
	const needs = status({ state: "needs_login", authURL: "https://login.example/a" });
	const { call, calls } = fakeCall([needs, needs, needs, status({ state: "ready", url: "https://h.t.ts.net" })]);
	const code = await setup({
		call,
		print: l => out.push(l),
		root: "/r",
		version: "9.9.9",
		env: { OMC_TSNET_BIN: "/dev/null" },
		sleep: async () => {},
	});
	expect(code).toBe(0);
	expect(calls.filter(c => c === "status").length).toBe(3);
	expect(out.filter(l => l === "sign in: https://login.example/a").length).toBe(1);
	expect(out.filter(l => l === "waiting for you to sign in…").length).toBe(1);
});

test("setup installs the sidecar unless OMC_TSNET_BIN is set", async () => {
	const installed: string[] = [];
	const { call } = fakeCall([status({ state: "ready", url: "https://h.t.ts.net" })]);
	await setup({
		call,
		print: () => {},
		root: "/r",
		version: "9.9.9",
		env: {},
		install: async (o) => {
			installed.push(`${o.root}@${o.version}`);
			return "/r/bin/omc-tsnet";
		},
		sleep: async () => {},
	});
	expect(installed).toEqual(["/r@9.9.9"]);
});

test("connectorURL appends /mcp once", () => {
	expect(connectorURL("https://h.t.ts.net/")).toBe("https://h.t.ts.net/mcp");
});

test("allow validates CIDR before calling the daemon", async () => {
	const out: string[] = [];
	const { call, calls } = fakeCall([status({ state: "stopped" })]);
	const code = await runRemote(["allow", "not-a-cidr"], { call, print: (l) => out.push(l), root: "/r", version: "0" });
	expect(code).toBe(2);
	expect(calls).toEqual([]);
	expect(isCidr("203.0.113.7/32")).toBe(true);
	expect(isCidr("203.0.113.7/33")).toBe(false);
});

test("token prints the plaintext once from the daemon reply", async () => {
	const out: string[] = [];
	const call = async () => ({ token: "abc" });
	expect(await runRemote(["token"], { call, print: (l) => out.push(l), root: "/r", version: "0" })).toBe(0);
	expect(out[0]).toContain("abc");
});
