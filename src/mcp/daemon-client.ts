import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ClientCall, type ClientFrame, type ClientOp, type Envelope, LineDecoder, PROTOCOL_VERSION, encode, paths } from "../protocol.ts";

/** Invokes one daemon op for a chat; transport-agnostic so any MCP transport can reuse the tool layer. */
export type CallFn = (chat: string, op: ClientOp, args: Record<string, unknown>) => Promise<Envelope>;

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONNECT_TIMEOUT_MS = 10_000;

function readToken(root: string): string | undefined {
	const file = paths(root).secrets;
	if (!existsSync(file)) return undefined;
	try {
		const token = JSON.parse(readFileSync(file, "utf8")).token;
		return typeof token === "string" && token ? token : undefined;
	} catch {
		return undefined;
	}
}

/** Detached daemon start; the daemon's flock makes duplicate starts exit harmlessly. */
function startDaemon(root: string): void {
	const child = spawn(process.execPath, [join(PKG_ROOT, "src", "daemon", "main.ts")], {
		detached: true,
		stdio: "ignore",
		env: { ...process.env, OMC_HOME: root },
	});
	child.unref();
}

function connectSocket(socketPath: string): Promise<Socket> {
	const { promise, resolve, reject } = Promise.withResolvers<Socket>();
	const sock = connect(socketPath);
	sock.once("connect", () => resolve(sock));
	sock.once("error", reject);
	return promise;
}

/**
 * Client for the daemon socket. Keeps one authenticated connection, multiplexes calls by id,
 * reconnects on drop, and autostarts the daemon when it is not reachable.
 */
export class DaemonClient {
	readonly #root: string;
	readonly #role: "cli" | "mcp";
	#sock: Promise<Socket> | undefined;
	#decoder = new LineDecoder();
	#pending = new Map<string, { resolve: (env: Envelope) => void; reject: (err: Error) => void }>();
	#seq = 0;

	constructor(root = paths().root, role: "cli" | "mcp" = "mcp") {
		this.#root = root;
		this.#role = role;
	}

	/** Sends one op for `chat`; resolves with the daemon's Envelope (long-polls are not time-limited here). */
	call: CallFn = async (chat, op, args) => {
		const sock = await this.#connection();
		const id = `${process.pid}-${++this.#seq}`;
		const frame: ClientCall = { t: "call", id, chat, op, args };
		const { promise, resolve, reject } = Promise.withResolvers<Envelope>();
		this.#pending.set(id, { resolve, reject });
		sock.write(encode(frame));
		return promise;
	};

	#connection(): Promise<Socket> {
		this.#sock ??= this.#open().catch(err => {
			this.#sock = undefined;
			throw err;
		});
		return this.#sock;
	}

	async #open(): Promise<Socket> {
		// Dial first: #dial autostarts the daemon, which is what writes the token #waitForToken reads.
		const sock = await this.#dial(paths(this.#root).socket);
		const token = await this.#waitForToken();
		sock.write(encode({ t: "client", proto: PROTOCOL_VERSION, token, role: this.#role }));
		sock.on("data", chunk => {
			for (const frame of this.#decoder.push(chunk.toString("utf8")) as ClientFrame[]) {
				if (frame.t !== "result") continue;
				const waiter = this.#pending.get(frame.id);
				if (!waiter) continue;
				this.#pending.delete(frame.id);
				waiter.resolve(frame.envelope);
			}
		});
		const drop = (reason: Error) => {
			this.#sock = undefined;
			for (const [id, waiter] of this.#pending) {
				this.#pending.delete(id);
				waiter.reject(reason);
			}
		};
		sock.on("error", drop);
		sock.on("close", () => drop(new Error("daemon connection closed")));
		return sock;
	}

	/** Dials the socket, autostarting the daemon and retrying with backoff while it comes up. */
	async #dial(socketPath: string): Promise<Socket> {
		let started = false;
		let delay = 50;
		const deadline = Date.now() + CONNECT_TIMEOUT_MS;
		for (;;) {
			try {
				return await connectSocket(socketPath);
			} catch (err) {
				if (Date.now() >= deadline) throw new Error(`daemon unreachable at ${socketPath}: ${(err as Error).message}`);
				if (!started) {
					startDaemon(this.#root);
					started = true;
				}
				await Bun.sleep(delay);
				delay = Math.min(delay * 2, 500);
			}
		}
	}

	/** The daemon writes secrets.json on start; wait briefly for it after an autostart. */
	async #waitForToken(): Promise<string> {
		const deadline = Date.now() + CONNECT_TIMEOUT_MS;
		for (;;) {
			const token = readToken(this.#root);
			if (token) return token;
			if (Date.now() >= deadline) throw new Error(`no daemon token in ${paths(this.#root).secrets}`);
			await Bun.sleep(100);
		}
	}
}
