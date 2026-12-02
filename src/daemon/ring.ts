import type { SessionEvent } from "../protocol.ts";

export interface StoredEvent {
	seq: number;
	at: string;
	ev: SessionEvent;
}

type Obj = Record<string, unknown>;

const RING_CAP = 2000;
const TEXT_CAP = 2000;
const ARG_CAP = 200;

/** Per-session event ring. `seq` is monotonic for the session's lifetime and doubles as the cursor. */
export class EventRing {
	#items: StoredEvent[] = [];
	#seq = 0;
	#waiters = new Set<() => void>();

	get latest(): number {
		return this.#seq;
	}

	push(ev: SessionEvent): void {
		this.#items.push({ seq: ++this.#seq, at: new Date().toISOString(), ev });
		if (this.#items.length > RING_CAP) this.#items.shift();
		for (const wake of this.#waiters) wake();
		this.#waiters.clear();
	}

	since(cursor: number): StoredEvent[] {
		return this.#items.filter((e) => e.seq > cursor);
	}

	/** Resolves as soon as an event newer than `cursor` exists, or after `ms`. */
	async waitAfter(cursor: number, ms: number): Promise<void> {
		const deadline = Date.now() + ms;
		while (this.#seq <= cursor && Date.now() < deadline) await this.#wait(deadline - Date.now());
	}

	#wait(ms: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const done = () => {
			clearTimeout(timer);
			this.#waiters.delete(done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		this.#waiters.add(done);
		return promise;
	}
}

function cut(s: string, n: number): string {
	return s.length > n ? `${s.slice(0, n)}…` : s;
}

function textOf(m: unknown): string {
	if (typeof m === "string") return m;
	const c = (m as Obj | null | undefined)?.content;
	if (typeof c === "string") return c;
	if (Array.isArray(c)) {
		return c
			.map((p) => {
				const t = (p as Obj | null)?.text;
				return typeof t === "string" ? t : "";
			})
			.join("");
	}
	return JSON.stringify(m) ?? "";
}

/** Compact form for `events` detail=summary; null drops the event entirely. */
export function summarize(ev: SessionEvent): SessionEvent | null {
	const o = ev as Obj;
	switch (ev.type) {
		case "message_update":
			return null;
		case "message_end": {
			const { message, ...rest } = o;
			const parts = (message as Obj | undefined)?.content;
			const calls = Array.isArray(parts)
				? parts.flatMap((p: Obj) =>
						p.type === "toolCall" || p.type === "tool_use"
							? [`${String(p.name)} ${cut(JSON.stringify(p.arguments ?? p.input) ?? "", ARG_CAP)}`]
							: [],
					)
				: [];
			return { ...rest, type: "message_end", text: cut(textOf(message), TEXT_CAP), ...(calls.length ? { toolCalls: calls } : {}) };
		}
		case "tool_execution_start":
			return { type: ev.type, toolName: o.toolName, args: cut(JSON.stringify(o.args) ?? "", ARG_CAP) };
		case "tool_execution_end":
			return { type: ev.type, toolName: o.toolName, isError: o.isError === true };
		default:
			return ev;
	}
}
