import { timingSafeEqual } from "node:crypto";
import type { Socket } from "bun";
import {
	type ClientCall,
	type ClientHello,
	type DaemonToExt,
	encode,
	type ExtToDaemon,
	type HelloFrame,
	PROTOCOL_VERSION,
} from "../protocol.ts";
import { type Daemon, HelloRejected } from "./state.ts";

interface Conn {
	buf: string;
	decoder: TextDecoder;
	ext?: { sessionId: string; wire: { send(f: DaemonToExt): void } };
	client?: boolean;
	/** Releases this client connection's hold on the daemon; set on `client` hello. */
	release?: () => void;
	/** Bytes Bun's socket did not accept yet; flushed on `drain`. */
	out: Buffer[];
}

/** Bun sockets write partially under backpressure; queue the remainder so large frames arrive whole. */
function send(s: Socket<Conn>, text: string): void {
	const q = s.data.out;
	const bytes = Buffer.from(text);
	if (q.length > 0) {
		q.push(bytes);
		return;
	}
	const n = s.write(bytes);
	if (n < bytes.length) q.push(bytes.subarray(Math.max(n, 0)));
}

function flush(s: Socket<Conn>): void {
	const q = s.data.out;
	while (q.length > 0) {
		const head = q[0]!;
		const n = s.write(head);
		if (n < head.length) {
			q[0] = head.subarray(Math.max(n, 0));
			return;
		}
		q.shift();
	}
}

/** Unix-socket transport: JSONL frames, extension hello or token-authenticated client calls. */
export function listen(path: string, token: string, daemon: Daemon): { stop(): void } {
	const expected = Buffer.from(token);
	const socket = Bun.listen<Conn>({
		unix: path,
		socket: {
			open(s) {
				s.data = { buf: "", decoder: new TextDecoder(), out: [] };
			},
			drain(s) {
				flush(s);
			},
			data(s, chunk) {
				const conn = s.data;
				conn.buf += conn.decoder.decode(chunk, { stream: true });
				for (let nl = conn.buf.indexOf("\n"); nl >= 0; nl = conn.buf.indexOf("\n")) {
					const line = conn.buf.slice(0, nl);
					conn.buf = conn.buf.slice(nl + 1);
					if (line.trim())
						onLine(s, line).catch(err => {
							console.error("[oh-my-claude daemon] frame failed:", err);
							s.end();
						});
				}
			},
			close(s) {
				const ext = s.data.ext;
				if (ext) daemon.detachExt(ext.sessionId, ext.wire);
				s.data.release?.();
			},
			error() {},
		},
	});

	async function onLine(s: Socket<Conn>, line: string): Promise<void> {
		const conn = s.data;
		const msg: { t?: unknown } = JSON.parse(line);
		if (conn.ext) {
			daemon.onExtFrame(conn.ext.sessionId, msg as ExtToDaemon);
			return;
		}
		if (conn.client) {
			if (msg.t !== "call") return;
			// The transport, not the client, says where a call came from.
			const call: ClientCall = { ...(msg as ClientCall), origin: { via: "unix" } };
			const release = daemon.hold();
			try {
				const envelope = await daemon.handle(call);
				send(s, encode({ t: "result", id: call.id, envelope }));
			} finally {
				release();
			}
			return;
		}
		if (msg.t === "hello") {
			const h = msg as HelloFrame;
			if (h.proto !== PROTOCOL_VERSION) {
				s.end();
				return;
			}
			const wire = { send: (f: DaemonToExt) => send(s, encode(f)) };
			let attachedChats: string[];
			try {
				attachedChats = daemon.attachExt(h, wire);
			} catch (e) {
				if (!(e instanceof HelloRejected)) throw e;
				send(s, encode({ t: "rejected", reason: e.message }));
				s.end();
				return;
			}
			conn.ext = { sessionId: h.sessionId, wire };
			send(s, encode({ t: "welcome", proto: PROTOCOL_VERSION, attachedChats }));
			return;
		}
		if (msg.t === "client") {
			const h = msg as ClientHello;
			if (h.proto !== PROTOCOL_VERSION || !sameToken(h.token)) {
				s.end();
				return;
			}
			conn.client = true;
			if (h.role === "cli") conn.release = daemon.hold();
			return;
		}
		s.end();
	}

	function sameToken(given: string): boolean {
		const g = Buffer.from(given);
		return g.length === expected.length && timingSafeEqual(g, expected);
	}

	return { stop: () => socket.stop(true) };
}
