/** Socket link to the daemon: connect, hello, decode frames, reconnect, autostart the daemon. */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { encode, LineDecoder, paths, type DaemonToExt, type ExtToDaemon, type HelloFrame } from "../protocol.ts";

const BACKOFF_MIN_MS = 250;
const BACKOFF_MAX_MS = 5_000;

export interface Link {
	send(frame: ExtToDaemon): void;
	close(): void;
	connected(): boolean;
}

/** Starts the daemon detached; its flock makes duplicate starts exit harmlessly. */
export function spawnDaemon(): void {
	const main = fileURLToPath(new URL("../daemon/main.ts", import.meta.url));
	if (!existsSync(main)) return;
	try {
		// Inside omp, execPath is the omp binary; BUN_BE_BUN=1 makes it behave as its embedded Bun (no bun install needed).
		const child = spawn(process.execPath, [main], {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, BUN_BE_BUN: "1" },
		});
		child.on("error", () => {});
		child.unref();
	} catch {
		// Best effort; the reconnect loop keeps retrying.
	}
}

export function createLink(opts: {
	getHello(): HelloFrame | undefined;
	onFrame(frame: DaemonToExt): void;
}): Link {
	const socketPath = paths().socket;
	let socket: Socket | undefined;
	let closed = false;
	let backoff = BACKOFF_MIN_MS;
	let spawnedThisRound = false;
	let timer: NodeJS.Timeout | undefined;
	let online = false;

	const scheduleReconnect = (): void => {
		if (closed || timer) return;
		timer = setTimeout(() => {
			timer = undefined;
			dial();
		}, backoff);
		backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
	};

	const dial = (): void => {
		if (closed) return;
		const decoder = new LineDecoder();
		const s = connect(socketPath);
		socket = s;
		let opened = false;
		s.on("connect", () => {
			opened = true;
			online = true;
			backoff = BACKOFF_MIN_MS;
			spawnedThisRound = false;
			const hello = opts.getHello();
			if (hello) s.write(encode(hello));
		});
		s.on("data", (chunk) => {
			// LineDecoder yields parsed JSON; the daemon is the only peer and speaks DaemonToExt.
			for (const frame of decoder.push(chunk.toString("utf8"))) opts.onFrame(frame as DaemonToExt);
		});
		s.on("error", () => {});
		s.on("close", () => {
			online = false;
			if (socket === s) socket = undefined;
			if (!opened && !spawnedThisRound) {
				spawnedThisRound = true;
				spawnDaemon();
			}
			scheduleReconnect();
		});
	};

	dial();

	return {
		send(frame) {
			if (socket && !socket.destroyed && socket.writable) socket.write(encode(frame));
		},
		connected() {
			return online && socket !== undefined && !socket.destroyed && socket.writable;
		},
		close() {
			closed = true;
			clearTimeout(timer);
			socket?.destroy();
			socket = undefined;
		},
	};
}
