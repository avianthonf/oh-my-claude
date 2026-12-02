import { mkdirSync, unlinkSync } from "node:fs";
import { Terminal } from "@xterm/headless";
import type { Subprocess, Socket } from "bun";
import { encode, LineDecoder, paths, type WrapRequest, type WrapResponse } from "../protocol.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const POLL_MS = 100;

/** `oh-my-claude wrap <cmd> [args]`: runs `cmd` on a PTY the wrapper owns, byte-transparent to the user's terminal. */
export async function runWrap(argv: string[]): Promise<never> {
	if (argv.length === 0) {
		process.stderr.write("usage: oh-my-claude wrap <cmd> [args]\n");
		process.exit(2);
	}
	if (!process.stdin.isTTY) return runUntouched(argv);
	return runOnPty(argv);
}

/** Non-TTY stdin: exec the command with inherited stdio and mirror its exit status. */
async function runUntouched(argv: string[]): Promise<never> {
	const proc = Bun.spawn(argv, { env: childEnv(), stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	const code = await proc.exited;
	if (proc.signalCode) reraise(proc.signalCode);
	process.exit(code);
}

async function runOnPty(argv: string[]): Promise<never> {
	const root = paths().root;
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const sockPath = `${root}/wrap-${process.pid}.sock`;
	try {
		unlinkSync(sockPath);
	} catch {
		// absent
	}

	const stdin = process.stdin;
	const cols = process.stdout.columns || 80;
	const rows = process.stdout.rows || 24;
	const screen = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
	let writes: Promise<void> = Promise.resolve();
	const feed = (bytes: Uint8Array) => {
		writes = writes.then(() => {
			const { promise, resolve } = Promise.withResolvers<void>();
			screen.write(bytes, resolve);
			return promise;
		});
	};

	// Child output goes to our stdout untouched; the headless mirror only serves `screen`/`type`.
	const proc: Subprocess = Bun.spawn(argv, {
		env: { ...childEnv(), OMC_WRAP_SOCK: sockPath },
		terminal: {
			cols,
			rows,
			data: (_term, bytes) => {
				const chunk = new Uint8Array(bytes);
				process.stdout.write(chunk);
				feed(chunk);
			},
		},
	});
	const term = proc.terminal!;

	let exited = false;
	const exitedP = proc.exited.then((code) => {
		exited = true;
		return code;
	});

	// Raw mode on the shared tty also disables output post-processing, so bytes reach the user's terminal exactly.
	const wasRaw = stdin.isRaw;
	stdin.setRawMode(true);
	stdin.resume();
	const onStdin = (chunk: Buffer) => {
		if (!exited) term.write(chunk);
	};
	stdin.on("data", onStdin);

	const onWinch = () => {
		const c = process.stdout.columns || 80;
		const r = process.stdout.rows || 24;
		term.resize(c, r);
		screen.resize(c, r);
	};
	process.on("SIGWINCH", onWinch);

	const forward = (sig: NodeJS.Signals) => () => {
		if (!exited) proc.kill(sig);
	};
	const onTerm = forward("SIGTERM");
	const onHup = forward("SIGHUP");
	process.on("SIGTERM", onTerm);
	process.on("SIGHUP", onHup);

	const prevUmask = process.umask(0o177); // socket is created 0600 from the start
	const server = Bun.listen<{ buf: LineDecoder }>({
		unix: sockPath,
		socket: {
			open(socket) {
				socket.data = { buf: new LineDecoder() };
			},
			data(socket, bytes) {
				for (const frame of socket.data.buf.push(new TextDecoder().decode(bytes))) {
					void handleRequest(frame as WrapRequest, socket);
				}
			},
		},
	});
	process.umask(prevUmask);

	const screenRows = async (): Promise<{ rows: string[]; cursor: { x: number; y: number }; cols: number }> => {
		await writes;
		const buf = screen.buffer.active;
		const out: string[] = [];
		for (let y = 0; y < screen.rows; y++) out.push(buf.getLine(buf.baseY + y)?.translateToString(true) ?? "");
		return { rows: out, cursor: { x: buf.cursorX, y: buf.cursorY }, cols: screen.cols };
	};

	const handleRequest = async (req: WrapRequest, socket: Socket<{ buf: LineDecoder }>) => {
		const reply = (res: WrapResponse) => socket.write(encode(res));
		if (req.t === "screen") {
			const s = await screenRows();
			reply({ t: "screen", id: req.id, rows: s.rows, cursor: s.cursor, cols: s.cols });
			return;
		}
		if (req.t === "type") {
			if (exited) return reply({ t: "typed", id: req.id, ok: false, error: "child_exited" });
			if (req.expect !== undefined) {
				const re = new RegExp(req.expect);
				const deadline = Date.now() + (req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
				for (;;) {
					const s = await screenRows();
					if (re.test(s.rows.join("\n"))) break;
					if (exited) return reply({ t: "typed", id: req.id, ok: false, error: "child_exited", screen: s.rows });
					if (Date.now() >= deadline) {
						return reply({ t: "typed", id: req.id, ok: false, error: "expect_timeout", screen: s.rows });
					}
					await Bun.sleep(POLL_MS);
				}
			}
			if (exited) return reply({ t: "typed", id: req.id, ok: false, error: "child_exited" });
			term.write(req.data);
			reply({ t: "typed", id: req.id, ok: true });
		}
	};

	const restore = () => {
		stdin.off("data", onStdin);
		process.off("SIGWINCH", onWinch);
		process.off("SIGTERM", onTerm);
		process.off("SIGHUP", onHup);
		stdin.setRawMode(wasRaw ?? false);
		stdin.pause();
		server.stop(true);
		try {
			unlinkSync(sockPath);
		} catch {
			// already gone
		}
	};

	const code = await exitedP;
	// Let the final output reach the user before restoring the terminal.
	await writes;
	const signal = proc.signalCode;
	restore();
	try {
		term.close();
	} catch {
		// already closed
	}
	if (signal) reraise(signal);
	process.exit(code);
}

/** Dies by the same signal the child did, so the caller's shell sees the real cause. */
function reraise(signal: NodeJS.Signals | number): never {
	if (typeof signal === "string") process.removeAllListeners(signal);
	process.kill(process.pid, signal);
	process.exit(1); // only reached if the signal's default action was overridden
}

/**
 * The wrapper may itself run under omp's embedded Bun (`BUN_BE_BUN=1`); the wrapped omp must not inherit that,
 * or it would act as Bun instead of omp.
 */
function childEnv(): Record<string, string> {
	const env: Record<string, string> = { ...process.env } as Record<string, string>;
	delete env.BUN_BE_BUN;
	return env;
}
