import { Terminal, type IBufferCell } from "@xterm/headless";
import type { Subprocess } from "bun";
import type { TypeTarget } from "./expect.ts";

const COLS = 200;
const ROWS = 50;
const EXIT_GRACE_MS = 5_000;

/** A child process on a real PTY whose output is mirrored into a headless xterm. */
export class PtyChild implements TypeTarget {
	readonly exited: Promise<number>;
	#proc: Subprocess;
	#term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
	#writes: Promise<void> = Promise.resolve();
	#done = false;

	get pid(): number {
		return this.#proc.pid;
	}

	constructor(argv: string[], opts: { cwd: string; env: Record<string, string> }) {
		this.#proc = Bun.spawn(argv, {
			cwd: opts.cwd,
			env: opts.env,
			terminal: {
				cols: COLS,
				rows: ROWS,
				data: (_term, bytes) => this.#feed(new Uint8Array(bytes)),
			},
		});
		this.exited = this.#proc.exited.then((code) => {
			this.#done = true;
			try {
				this.#proc.terminal?.close();
			} catch {
				// already closed
			}
			return code;
		});
	}

	#feed(bytes: Uint8Array): void {
		this.#writes = this.#writes.then(() => {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#term.write(bytes, resolve);
			return promise;
		});
	}

	/** Visible buffer as text, trailing blank rows removed. */
	async screen(): Promise<string> {
		await this.#writes;
		const buf = this.#term.buffer.active;
		const lines: string[] = [];
		for (let y = 0; y < buf.length; y++) lines.push(buf.getLine(y)?.translateToString(true) ?? "");
		return trimBlankRows(lines).join("\n");
	}

	/** Visible buffer without inline suggestions (dim or grey cells), which are not typed input. */
	async inputScreen(): Promise<string> {
		await this.#writes;
		const buf = this.#term.buffer.active;
		const lines: string[] = [];
		for (let y = 0; y < buf.length; y++) {
			const line = buf.getLine(y);
			let text = "";
			for (let x = 0; line && x < line.length; x++) {
				const cell = line.getCell(x);
				if (cell && !isSuggestion(cell)) text += cell.getChars() || " ";
			}
			lines.push(text.trimEnd());
		}
		return trimBlankRows(lines).join("\n");
	}

	async type(text: string, enter: boolean): Promise<void> {
		if (this.#done) throw new Error("pty child has exited");
		this.#proc.terminal?.write(enter ? `${text}\r` : text);
	}

	/** Graceful stop: `/exit`, then SIGTERM after 5 s, then SIGKILL after 5 more. */
	async stop(): Promise<void> {
		if (this.#done) return;
		await this.type("/exit", true).catch(() => {}); // child may exit mid-write
		if (await settles(this.exited, EXIT_GRACE_MS)) return;
		this.#proc.kill("SIGTERM");
		if (await settles(this.exited, EXIT_GRACE_MS)) return;
		this.#proc.kill("SIGKILL");
		await this.exited;
	}
}

/** True if `p` settles within `ms`; false on timeout. */
async function settles(p: Promise<unknown>, ms: number): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<false>();
	const timer = setTimeout(() => resolve(false), ms);
	const ok = await Promise.race([p.then(() => true), promise]);
	clearTimeout(timer);
	return ok;
}

/** Omp draws its inline suggestion dimmed or in grey; neither is text the user typed. */
function isSuggestion(cell: IBufferCell): boolean {
	if (cell.isDim()) return true;
	return cell.isFgPalette() && cell.getFgColor() === 8;
}

function trimBlankRows(lines: string[]): string[] {
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}
