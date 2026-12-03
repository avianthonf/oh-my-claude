import type { SessionEvent } from "../protocol.ts";

export interface StoredEvent {
	seq: number;
	at: string;
	ev: SessionEvent;
}

type Obj = Record<string, unknown>;

const RING_CAP = 2000;
const TEXT_CAP = 1000;
const HEAD_CAP = 300;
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

/**
 * Compact form for `events` detail=summary. Keeps user and assistant text, tool calls (name + intent),
 * tool results (isError + head), and plan/mode/busy changes. Everything else, including turn_end, agent_end
 * and custom or system messages, is dropped (null).
 */
export function summarize(ev: SessionEvent): SessionEvent | null {
	const o = ev as Obj;
	switch (ev.type) {
		case "message_end": {
			const message = o.message as Obj | undefined;
			if (message?.role === "user") return { type: "message_end", role: "user", text: cut(textOf(message), TEXT_CAP) };
			if (message?.role === "assistant") {
				const parts = Array.isArray(message.content) ? (message.content as Obj[]) : [];
				const calls = parts.flatMap((p) => (p.type === "toolCall" || p.type === "tool_use" ? [toolCall(p)] : []));
				return {
					type: "message_end",
					role: "assistant",
					text: cut(textOf(message), TEXT_CAP),
					...(calls.length ? { toolCalls: calls } : {}),
				};
			}
			return null; // toolResult messages are summarized by tool_execution_end
		}
		case "tool_execution_start":
			return { type: ev.type, toolName: o.toolName, intent: intentOf(o.args) };
		case "tool_execution_end":
			return { type: ev.type, toolName: o.toolName, isError: o.isError === true, head: cut(textOf(o.result), HEAD_CAP) };
		case "plan_review_requested": {
			const { planContent: _planContent, ...rest } = o;
			return rest as SessionEvent;
		}
		case "plan_review_resolved":
		case "mode_changed":
		case "busy":
			return ev;
		default:
			return null;
	}
}

function toolCall(p: Obj): { name: string; intent?: string } {
	const intent = intentOf(p.arguments ?? p.input);
	return { name: String(p.name), ...(intent ? { intent } : {}) };
}

function intentOf(args: unknown): string | undefined {
	const a = args as Obj | null | undefined;
	const s = typeof a?.i === "string" ? a.i : typeof a?.intent === "string" ? a.intent : undefined;
	return s === undefined ? undefined : cut(s, ARG_CAP);
}

/** Byte budget for one `events` page. */
export const EVENTS_BUDGET_BYTES = 100_000;
/** Longest string kept verbatim in a `detail=full` event. */
export const FIELD_CAP_BYTES = 8_192;

/** Deep-copies `ev`, cutting every string over FIELD_CAP_BYTES and flagging the event `truncated`. */
export function capEvent(ev: SessionEvent): SessionEvent {
	let truncated = false;
	const walk = (v: unknown): unknown => {
		if (typeof v === "string") {
			if (v.length <= FIELD_CAP_BYTES) return v;
			truncated = true;
			return `${v.slice(0, FIELD_CAP_BYTES)}…[truncated ${v.length - FIELD_CAP_BYTES} chars]`;
		}
		if (Array.isArray(v)) return v.map(walk);
		if (v !== null && typeof v === "object") {
			return Object.fromEntries(Object.entries(v as Obj).map(([k, x]) => [k, walk(x)]));
		}
		return v;
	};
	const out = walk(ev) as Obj;
	if (truncated) out.truncated = true;
	return out as SessionEvent;
}

/**
 * Maps stored events to a page of at most `budget` bytes of JSON. Events `summarize` drops are skipped but
 * still advance the cursor. The first event is always included. `cursor` is the seq of the last event consumed.
 */
export function pageEvents(
	stored: StoredEvent[],
	full: boolean,
	budget = EVENTS_BUDGET_BYTES,
): { events: { seq: number; at: string; ev: SessionEvent }[]; cursor: number | undefined; more: boolean } {
	const events: { seq: number; at: string; ev: SessionEvent }[] = [];
	let cursor: number | undefined;
	let bytes = 0;
	for (const e of stored) {
		const ev = full ? capEvent(e.ev) : summarize(e.ev);
		if (!ev) {
			cursor = e.seq;
			continue;
		}
		const item = { seq: e.seq, at: e.at, ev };
		const size = Buffer.byteLength(JSON.stringify(item));
		if (events.length > 0 && bytes + size > budget) return { events, cursor, more: true };
		events.push(item);
		bytes += size;
		cursor = e.seq;
	}
	return { events, cursor, more: false };
}
