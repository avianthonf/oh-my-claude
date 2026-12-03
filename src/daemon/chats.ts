import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { InboxItem } from "../protocol.ts";

export interface PendingItem extends InboxItem {
	chat: string;
}

const key = (chat: string, sessionId: string) => `${chat}\u0000${sessionId}`;

/** Per-chat inboxes (drained on every envelope for that chat) and per-chat, per-session event cursors. */
export class Chats {
	#inbox = new Map<string, InboxItem[]>();
	#cursors = new Map<string, number>();

	notify(chat: string, item: Omit<InboxItem, "id" | "at">): void {
		this.#push(chat, { id: randomUUID(), at: new Date().toISOString(), ...item });
	}

	drain(chat: string): InboxItem[] {
		const items = this.#inbox.get(chat) ?? [];
		this.#inbox.delete(chat);
		return items;
	}

	cursor(chat: string, sessionId: string): number {
		return this.#cursors.get(key(chat, sessionId)) ?? 0;
	}

	setCursor(chat: string, sessionId: string, seq: number): void {
		this.#cursors.set(key(chat, sessionId), seq);
	}

	/** Moves every chat's cursor for `from` to `to` (a session continuing under a new id keeps its event ring). */
	renameSession(from: string, to: string): void {
		for (const [k, seq] of [...this.#cursors]) {
			const [chat, sid] = k.split("\u0000") as [string, string];
			if (sid !== from) continue;
			this.#cursors.delete(k);
			this.#cursors.set(key(chat, to), seq);
		}
	}

	pending(): PendingItem[] {
		return [...this.#inbox].flatMap(([chat, items]) => items.map((i) => ({ ...i, chat })));
	}

	restore(items: PendingItem[]): void {
		for (const { chat, ...item } of items) this.#push(chat, item);
	}

	#push(chat: string, item: InboxItem): void {
		const q = this.#inbox.get(chat) ?? [];
		q.push(item);
		this.#inbox.set(chat, q);
	}

	/** Removes notices about a resolved request from every chat's inbox. */
	dropRequest(sessionId: string, requestId: string): void {
		for (const [chat, items] of this.#inbox) {
			const kept = items.filter((i) => !(i.sessionId === sessionId && i.requestId === requestId));
			if (kept.length === 0) this.#inbox.delete(chat);
			else this.#inbox.set(chat, kept);
		}
	}
}

export function persistPending(path: string, items: PendingItem[]): void {
	if (items.length === 0) return;
	writeFileSync(path, items.map((i) => `${JSON.stringify(i)}\n`).join(""), { mode: 0o600 });
}

export function loadPending(path: string): PendingItem[] {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	return text
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l) => JSON.parse(l) as PendingItem);
}
