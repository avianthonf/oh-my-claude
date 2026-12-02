import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chmodSync, writeFileSync } from "node:fs";
import { encode, LineDecoder, type WrapResponse } from "../../src/protocol.ts";
import { installShim } from "../../src/wrap/shim.ts";

// Real-PTY integration tests: settle sleeps are deliberate where no observable event exists (stty raw, SIGWINCH).
const CLI = new URL("../../src/cli.ts", import.meta.url).pathname;
let home: string;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "omc-wrap-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});

interface Wrapped {
	pid: number;
	exited: Promise<number>;
	signalCode: () => NodeJS.Signals | number | null;
	out: () => Buffer;
	write: (data: string | Uint8Array) => void;
	resize: (cols: number, rows: number) => void;
	kill: () => void;
}

/** Runs `argv` on an outer PTY owned by this test. */
function spawnPty(argv: string[], cols = 80, rows = 24, extraEnv: Record<string, string> = {}): Wrapped {
	const chunks: Buffer[] = [];
	const proc = Bun.spawn(argv, {
		env: { ...process.env, OMC_HOME: home, ...extraEnv } as Record<string, string>,
		terminal: { cols, rows, data: (_t, bytes) => void chunks.push(Buffer.from(bytes)) },
	});
	const term = proc.terminal!;
	return {
		pid: proc.pid,
		exited: proc.exited,
		signalCode: () => proc.signalCode,
		out: () => Buffer.concat(chunks),
		write: (data) => term.write(data),
		resize: (c, r) => term.resize(c, r),
		kill: () => proc.kill("SIGTERM"),
	};
}

/** Runs `oh-my-claude wrap <child...>` on an outer PTY owned by this test. */
function spawnWrap(child: string[], cols = 80, rows = 24, extraEnv: Record<string, string> = {}): Wrapped {
	return spawnPty([process.execPath, CLI, "wrap", ...child], cols, rows, extraEnv);
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await Bun.sleep(20);
	}
}

const has = (w: Wrapped, needle: string | Uint8Array) => w.out().includes(Buffer.from(needle as string));

/** Child that prints its single argument verbatim. */
const printArg = (payload: string) => ["sh", "-c", 'printf "%s" "$1"', "sh", payload];

const SEQUENCES = [
	"\x1b[?1049h", // alt screen enter
	"\x1b[?1049l", // alt screen leave
	"\x1b[?2004h\x1b[200~pasted\x1b[201~", // bracketed paste on + markers
	"\x1b[?1000h\x1b[?1006h\x1b[<0;10;5M\x1b[<0;10;5m", // mouse mode + SGR report
	"\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\", // OSC 8 hyperlink
	"\x1b]52;c;aGVsbG8=\x07", // OSC 52 clipboard
	"\x1b[?u", // kitty keyboard query
	"\x1b[>1u\x1b[<u", // kitty push/pop
	"\x1b[38;2;255;128;0mtruecolor\x1b[0m", // truecolor SGR
	"\x1b]10;?\x1b\\", // OSC colour query
];

for (const seq of SEQUENCES) {
	test(`output passthrough is byte-exact: ${JSON.stringify(seq)}`, async () => {
		const w = spawnWrap(printArg(seq));
		expect(await w.exited).toBe(0);
		expect(has(w, seq)).toBe(true);
	});
}

test("output passthrough of all sequences in one stream", async () => {
	const all = SEQUENCES.join("");
	const w = spawnWrap(printArg(all));
	await w.exited;
	expect(has(w, all)).toBe(true);
});

test("input bytes (bracketed paste, mouse, kitty reply) reach the child unmodified", async () => {
	const input = "\x1b[200~paste\x1b[201~\x1b[<0;1;1M\x1b[?0u";
	// Child reads exactly the input length in raw mode and echoes it back verbatim.
	const w = spawnWrap(["sh", "-c", `stty raw -echo; head -c ${input.length}`]);
	await Bun.sleep(300);
	w.write(input);
	expect(await w.exited).toBe(0);
	expect(has(w, input)).toBe(true);
});

test("resize propagates to the child PTY", async () => {
	const w = spawnWrap(["sh", "-c", "printf READY; read x; stty size"], 80, 24);
	await until(() => has(w, "READY"));
	w.resize(100, 30);
	await Bun.sleep(300);
	w.write("\n");
	expect(await w.exited).toBe(0);
	expect(w.out().toString()).toContain("30 100");
});

test("Ctrl-C reaches the child as SIGINT", async () => {
	const w = spawnWrap(["sh", "-c", 'trap "echo GOT_INT; exit 3" INT; printf READY; while :; do sleep 0.05; done']);
	await until(() => has(w, "READY"));
	w.write("\x03");
	expect(await w.exited).toBe(3);
	expect(has(w, "GOT_INT")).toBe(true);
});

test("Ctrl-Z reaches the child as SIGTSTP and the wrapper stays alive", async () => {
	const w = spawnWrap([
		"sh",
		"-c",
		'trap "echo GOT_TSTP" TSTP; trap "exit 0" INT; printf READY; while :; do sleep 0.05; done',
	]);
	await until(() => has(w, "READY"));
	w.write("\x1a");
	await until(() => has(w, "GOT_TSTP"));
	expect(w.signalCode()).toBeNull();
	w.write("\x03");
	expect(await w.exited).toBe(0);
});

test("child exit code propagates", async () => {
	const w = spawnWrap(["sh", "-c", "exit 42"]);
	expect(await w.exited).toBe(42);
});

test("child signal death re-raises on the wrapper", async () => {
	const w = spawnWrap(["sh", "-c", "kill -TERM $$"]);
	await w.exited;
	expect(w.signalCode()).toBe("SIGTERM");
});

test("non-TTY stdin execs the command untouched", async () => {
	const proc = Bun.spawn(
		[process.execPath, CLI, "wrap", "sh", "-c", 'cat; printf "[%s]" "$OMC_WRAP_SOCK"; exit 5'],
		{ stdin: new Blob(["hi\n"]), stdout: "pipe", stderr: "pipe" },
	);
	const out = await new Response(proc.stdout).text();
	expect(await proc.exited).toBe(5);
	expect(out).toBe("hi\n[]");
});

test("screen and type over the socket honour expect", async () => {
	const w = spawnWrap(["sh", "-c", 'printf "NAME? "; read n; printf "hi %s\\n" "$n"; sleep 30']);
	await until(() => has(w, "NAME?"));
	const sock = join(home, `wrap-${w.pid}.sock`);
	expect(statSync(sock).mode & 0o777).toBe(0o600);

	const replies: WrapResponse[] = [];
	const decoder = new LineDecoder();
	const socket = await Bun.connect({
		unix: sock,
		socket: {
			data: (_s, bytes) => {
				for (const f of decoder.push(new TextDecoder().decode(bytes))) replies.push(f as WrapResponse);
			},
		},
	});
	const ask = async (frame: object) => {
		const before = replies.length;
		socket.write(encode(frame));
		await until(() => replies.length > before);
		return replies[replies.length - 1];
	};

	const screen = (await ask({ t: "screen", id: "1" })) as Extract<WrapResponse, { t: "screen" }>;
	expect(screen.rows.join("\n")).toContain("NAME?");

	const typed = await ask({ t: "type", id: "2", data: "bob\n", expect: "NAME\\?", timeoutMs: 2000 });
	expect(typed).toEqual({ t: "typed", id: "2", ok: true });
	await until(() => has(w, "hi bob"));

	const miss = (await ask({ t: "type", id: "3", data: "x\n", expect: "NEVER", timeoutMs: 200 })) as Extract<WrapResponse, { ok: false }>;
	expect(miss.error).toBe("expect_timeout");

	socket.end();
	w.kill();
	await w.exited;
	expect(existsSync(sock)).toBe(false);
});

test("socket file is removed when the wrapper exits", async () => {
	const w = spawnWrap(["sh", "-c", "exit 0"]);
	await w.exited;
	expect(readdirSync(home).filter((f) => f.startsWith(`wrap-${w.pid}`))).toEqual([]);
});

test("BUN_BE_BUN is removed from the wrapped child's env (TTY path)", async () => {
	const w = spawnWrap(['sh', '-c', 'printf "[%s]" "${BUN_BE_BUN-unset}"'], 80, 24, { BUN_BE_BUN: "1" });
	expect(await w.exited).toBe(0);
	expect(w.out().toString()).toContain("[unset]");
});

test("BUN_BE_BUN is removed from the wrapped child's env (non-TTY path)", async () => {
	const proc = Bun.spawn(
		[process.execPath, CLI, "wrap", "sh", "-c", 'printf "[%s]" "${BUN_BE_BUN-unset}"'],
		{ stdin: new Blob([""]), stdout: "pipe", env: { ...process.env, BUN_BE_BUN: "1" } as Record<string, string> },
	);
	expect(await new Response(proc.stdout).text()).toBe("[unset]");
	expect(await proc.exited).toBe(0);
});

/** Fake "real omp": under BUN_BE_BUN=1 it runs the wrapper CLI with real bun; otherwise it reports OMC_WRAP_SOCK. */
function fakeRealOmp(dir: string): void {
	const target = join(dir, "omp");
	writeFileSync(
		target,
		'#!/bin/sh\nif [ "${BUN_BE_BUN:-}" = 1 ]; then exec ' +
			`'${process.execPath.replaceAll("'", "'\\''")}' "$@"; fi\n` +
			'printf "[%s]" "$OMC_WRAP_SOCK"\nsleep 1\n',
	);
	chmodSync(target, 0o755);
}

test("shim on a TTY wraps the real omp and the child sees OMC_WRAP_SOCK", async () => {
	const bin = mkdtempSync(join(tmpdir(), "omc-shim-bin-"));
	const shimDir = mkdtempSync(join(tmpdir(), "omc-shim-"));
	try {
		fakeRealOmp(bin);
		const { target } = installShim(shimDir);
		const w = spawnPty([target], 80, 24, { PATH: `${shimDir}:${bin}:${process.env.PATH ?? ""}` });
		const sock = join(home, `wrap-${w.pid}.sock`);
		await until(() => existsSync(sock));
		expect(await w.exited).toBe(0);
		expect(w.out().toString()).toContain(`[${sock}]`);
	} finally {
		rmSync(bin, { recursive: true, force: true });
		rmSync(shimDir, { recursive: true, force: true });
	}
});

test("shim with piped stdout execs the real omp untouched", async () => {
	const bin = mkdtempSync(join(tmpdir(), "omc-shim-bin-"));
	const shimDir = mkdtempSync(join(tmpdir(), "omc-shim-"));
	try {
		fakeRealOmp(bin);
		const { target } = installShim(shimDir);
		const w = spawnPty(["sh", "-c", `"${target}" | cat`], 80, 24, {
			PATH: `${shimDir}:${bin}:${process.env.PATH ?? ""}`,
		});
		expect(await w.exited).toBe(0);
		expect(w.out().toString()).toContain("[]");
		expect(readdirSync(home).filter((f) => f.startsWith("wrap-"))).toEqual([]);
	} finally {
		rmSync(bin, { recursive: true, force: true });
		rmSync(shimDir, { recursive: true, force: true });
	}
});
