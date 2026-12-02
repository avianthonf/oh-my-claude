import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sidecar, type SidecarStatus } from "../../src/remote/sidecar";

test("supervisor keeps one child through needs_login -> ready without restarting", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omc-sidecar-"));
	const seen: SidecarStatus[] = [];
	let spawns = 0;
	const { promise: ready, resolve: resolveReady } = Promise.withResolvers<void>();
	const fakeSpawn = (_bin: string, _args: string[], _opts: unknown): ChildProcess => {
		spawns++;
		// Fake omc-tsnet: report needs_login then ready; exits on stdin EOF like the real sidecar.
		const script = [
			`process.stdout.write(JSON.stringify({event:"needs_login",authURL:"https://login.example/a"})+"\\n");`,
			`process.stdout.write(JSON.stringify({event:"ready",url:"https://h.t.ts.net"})+"\\n");`,
			`process.stdin.on("end",()=>process.exit(0)); process.stdin.resume();`,
		].join("");
		return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
	};

	const sc = new Sidecar({
		bin: () => process.execPath,
		args: () => [],
		logPath: join(dir, "sidecar.log"),
		onChange: s => {
			seen.push(s);
			if (s.state === "ready") resolveReady();
		},
		spawn: fakeSpawn as never,
	});
	sc.start();
	await ready;
	sc.stop();
	rmSync(dir, { recursive: true, force: true });

	expect(spawns).toBe(1);
	const states = seen.map(s => s.state);
	expect(states.indexOf("needs_login")).toBeGreaterThanOrEqual(0);
	expect(states.indexOf("needs_login")).toBeLessThan(states.indexOf("ready"));
});

test("a child that stays in needs_login is never restarted or failure-counted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omc-sidecar-"));
	let spawns = 0;
	const { promise: waiting, resolve: onWaiting } = Promise.withResolvers<void>();
	const fakeSpawn = (_bin: string, _args: string[], _opts: unknown): ChildProcess => {
		spawns++;
		const script = [
			`process.stdout.write(JSON.stringify({event:"needs_login",authURL:"https://login.example/a"})+"\\n");`,
			`process.stdin.on("end",()=>process.exit(0)); process.stdin.resume();`,
		].join("");
		return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
	};
	const sc = new Sidecar({
		bin: () => process.execPath,
		args: () => [],
		logPath: join(dir, "sidecar.log"),
		baseDelayMs: 1,
		maxDelayMs: 1,
		onChange: s => {
			if (s.state === "needs_login") onWaiting();
		},
		spawn: fakeSpawn as never,
	});
	sc.start();
	await waiting;
	// Real timers on purpose: any supervisor timeout or backoff (1 ms here) would have restarted the child by now.
	await Bun.sleep(100);
	expect(spawns).toBe(1);
	expect(sc.status().state).toBe("needs_login");
	sc.stop();
	rmSync(dir, { recursive: true, force: true });
});

test("already_running is fatal: the child exits and is not restarted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omc-sidecar-"));
	let spawns = 0;
	const { promise: errored, resolve: onErrored } = Promise.withResolvers<void>();
	const fakeSpawn = (_bin: string, _args: string[], _opts: unknown): ChildProcess => {
		spawns++;
		const script = `process.stdout.write(JSON.stringify({event:"error",code:"already_running",message:"held"})+"\\n");process.exit(3);`;
		return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
	};
	const sc = new Sidecar({
		bin: () => process.execPath,
		args: () => [],
		logPath: join(dir, "sidecar.log"),
		baseDelayMs: 1,
		maxDelayMs: 1,
		onChange: s => {
			if (s.state === "error") onErrored();
		},
		spawn: fakeSpawn as never,
	});
	sc.start();
	await errored;
	// Real timers on purpose: a restart would have fired after the 1 ms backoff once the child exited.
	await Bun.sleep(100);
	expect(spawns).toBe(1);
	expect(sc.status().error?.code).toBe("already_running");
	sc.stop();
	rmSync(dir, { recursive: true, force: true });
});
