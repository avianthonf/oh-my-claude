import { randomUUID } from "node:crypto";
import { encode, LineDecoder, type WrapRequest, type WrapResponse } from "../protocol.ts";
import type { TypeTarget } from "./expect.ts";

const WRAP_TIMEOUT_MS = 10_000;

type WrapBody = { t: "screen" } | { t: "type"; data: string; expect?: string; timeoutMs?: number };
type WrapReply<K extends WrapResponse["t"]> = Extract<WrapResponse, { t: K }>;

/** One request per connection to the wrapper's control socket; the daemon is its only client. */
export async function wrapCall(sock: string, body: WrapBody, timeoutMs = WRAP_TIMEOUT_MS): Promise<WrapResponse> {
	const id = randomUUID();
	const req = { ...body, id } as WrapRequest;
	const { promise, resolve, reject } = Promise.withResolvers<WrapResponse>();
	let conn: { end(): void } | undefined;
	let settled = false;
	const finish = (err?: Error, res?: WrapResponse) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		conn?.end();
		if (err) reject(err);
		else if (res) resolve(res);
	};
	const timer = setTimeout(
		() => finish(new Error(`wrapper ${body.t} did not answer within ${timeoutMs} ms`)),
		timeoutMs,
	);
	const decoder = new LineDecoder();
	const text = new TextDecoder();
	try {
		await Bun.connect({
			unix: sock,
			socket: {
				open(s) {
					conn = s;
					s.write(encode(req));
				},
				data(_s, chunk) {
					for (const f of decoder.push(text.decode(chunk, { stream: true }))) {
						const r = f as WrapResponse;
						if (r.id === id) finish(undefined, r);
					}
				},
				close() {
					finish(new Error("wrapper closed the control socket"));
				},
				error(_s, e) {
					finish(e instanceof Error ? e : new Error(String(e)));
				},
			},
		});
	} catch (e) {
		finish(e instanceof Error ? e : new Error(String(e)));
	}
	return promise;
}

/** A session running under `oh-my-claude wrap`: screen and typing go through the wrapper's PTY. */
export class WrapTarget implements TypeTarget {
	constructor(readonly sock: string) {}

	async screen(): Promise<string> {
		const r = (await wrapCall(this.sock, { t: "screen" })) as WrapReply<"screen">;
		if (r.t !== "screen") throw new Error(`wrapper answered ${r.t} to a screen request`);
		return r.rows.join("\n").replace(/\s+$/, "");
	}

	/** Types `text` now; the wrapper PTY receives it as typed bytes. */
	async type(text: string, enter: boolean): Promise<void> {
		const data = enter ? `${text}\r` : text;
		const r = await wrapCall(this.sock, { t: "type", data });
		if (r.t !== "typed" || !r.ok) throw new Error(`wrapper type failed: ${r.t === "typed" ? r.error : r.t}`);
	}
}
