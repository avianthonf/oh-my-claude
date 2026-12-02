import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { existsSync, fchmodSync, openSync, writeSync } from "node:fs";

export type SidecarState = "stopped" | "starting" | "needs_login" | "ready" | "error";

export interface SidecarStatus {
	state: SidecarState;
	authURL?: string;
	url?: string;
	tailnetAddr?: string;
	error?: { code: "https_disabled" | "funnel_not_allowed" | "other" | "already_running"; message: string; fixURL?: string };
}

const ERROR_CODES = ["https_disabled", "funnel_not_allowed", "other", "already_running"] as const;

/** Parses one stdout status line from omc-tsnet. Unknown or malformed lines yield null. */
export function parseStatusLine(line: string): SidecarStatus | null {
	let msg: Record<string, unknown>;
	try {
		msg = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return null;
	}
	const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
	switch (msg.event) {
		case "needs_login":
			return { state: "needs_login", authURL: str(msg.authURL) };
		case "ready":
			return { state: "ready", url: str(msg.url), tailnetAddr: str(msg.tailnetAddr) };
		case "error": {
			const code = ERROR_CODES.find(c => c === msg.code) ?? "other";
			return {
				state: "error",
				error: { code, message: str(msg.message) ?? "sidecar error", fixURL: str(msg.fixURL) },
			};
		}
		default:
			return null;
	}
}

/** Calls onLine for each complete, non-empty line in buf; returns the trailing partial line. */
function eachLine(buf: string, onLine: (line: string) => void): string {
	for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (line) onLine(line);
	}
	return buf;
}

/** Append-only sidecar log (0600): one timestamped line per event. */
export class SidecarLog {
	readonly #fd: number;
	constructor(path: string) {
		this.#fd = openSync(path, "a", 0o600);
		fchmodSync(this.#fd, 0o600);
	}
	write(msg: string): void {
		writeSync(this.#fd, `${new Date().toISOString()} ${msg}\n`);
	}
}

export interface SidecarOptions {
	/** Path to the omc-tsnet binary; resolved at each launch. */
	bin: () => string;
	/** Arguments for `omc-tsnet serve ...`; resolved at each launch. */
	args: () => string[];
	/** Daemon-side log file (append, 0600): sidecar stderr, non-JSON stdout, and child pid/exit events. */
	logPath: string;
	onChange?: (status: SidecarStatus) => void;
	baseDelayMs?: number;
	maxDelayMs?: number;
	spawn?: typeof nodeSpawn;
}

/**
 * Supervises the omc-tsnet child. The daemon holds the child's stdin open; the child exits when that pipe
 * reaches EOF, so a daemon crash cannot leave an orphaned sidecar. Restarts use exponential backoff.
 */
export class Sidecar {
	#child?: ChildProcess;
	#want = false;
	#failures = 0;
	#timer?: ReturnType<typeof setTimeout>;
	#status: SidecarStatus = { state: "stopped" };
	readonly #opts: Required<Omit<SidecarOptions, "onChange">> & Pick<SidecarOptions, "onChange">;
	#fatal = false;
	readonly #log: SidecarLog;

	constructor(opts: SidecarOptions) {
		this.#opts = {
			baseDelayMs: 1000,
			maxDelayMs: 60_000,
			spawn: nodeSpawn,
			...opts,
		};
		this.#log = new SidecarLog(opts.logPath);
	}

	status(): SidecarStatus {
		return { ...this.#status };
	}

	start(): void {
		if (this.#want) return;
		this.#want = true;
		this.#launch();
	}

	stop(): void {
		this.#want = false;
		this.#fatal = false;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const child = this.#child;
		this.#child = undefined;
		child?.stdin?.end();
		child?.kill();
		this.#set({ state: "stopped" });
	}

	#set(status: SidecarStatus): void {
		this.#status = status;
		this.#opts.onChange?.(this.status());
	}

	#launch(): void {
		const bin = this.#opts.bin();
		if (!existsSync(bin)) {
			this.#set({ state: "error", error: { code: "other", message: "omc-tsnet is not installed" } });
			this.#scheduleRestart();
			return;
		}
		this.#set({ state: "starting" });
		const child = this.#opts.spawn(bin, ["serve", ...this.#opts.args()], { stdio: ["pipe", "pipe", "pipe"] });
		this.#child = child;
		this.#log.write(`started omc-tsnet pid ${child.pid}`);
		let out = "";
		let errBuf = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			out = eachLine(out + chunk, line => {
				const parsed = parseStatusLine(line);
				if (!parsed) {
					this.#log.write(`stdout: ${line}`);
					return;
				}
				if (parsed.state === "ready") this.#failures = 0;
				this.#set(parsed);
			});
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			errBuf = eachLine(errBuf + chunk, line => this.#log.write(`stderr: ${line}`));
		});
		child.on("error", e => {
			this.#log.write(`omc-tsnet pid ${child.pid} error: ${e.message}`);
			this.#exited(child);
		});
		child.on("exit", (code, signal) => {
			if (errBuf.trim()) this.#log.write(`stderr: ${errBuf.trim()}`);
			this.#log.write(`omc-tsnet pid ${child.pid} exited code=${code} signal=${signal}`);
			this.#exited(child);
		});
	}

	#exited(child: ChildProcess): void {
		if (this.#child !== child) return;
		this.#child = undefined;
		if (!this.#want) return;
		if (this.#status.error?.code === "already_running") {
			// Another instance owns the state dir; a restart would fail the same way, so stop until stop()/start().
			this.#fatal = true;
			return;
		}
		this.#failures += 1;
		if (this.#status.state !== "error") this.#set({ state: "error", error: { code: "other", message: "sidecar exited" } });
		this.#scheduleRestart();
	}

	#scheduleRestart(): void {
		if (!this.#want || this.#fatal) return;
		const delay = Math.min(this.#opts.maxDelayMs, this.#opts.baseDelayMs * 2 ** Math.max(0, this.#failures));
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (this.#want && !this.#child) this.#launch();
		}, delay);
	}
}
