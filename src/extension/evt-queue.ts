/** Bounded FIFO for outgoing frames while the daemon link is down; overflow drops the oldest and counts it. */
export class EvtQueue<T> {
	#items: T[] = [];
	#dropped = 0;
	readonly #max: number;

	constructor(max: number) {
		this.#max = max;
	}

	push(item: T): void {
		if (this.#items.length >= this.#max) {
			this.#items.shift();
			this.#dropped++;
		}
		this.#items.push(item);
	}

	/** Returns everything queued plus the number dropped since the last drain, and resets both. */
	drain(): { items: T[]; dropped: number } {
		const items = this.#items;
		const dropped = this.#dropped;
		this.#items = [];
		this.#dropped = 0;
		return { items, dropped };
	}
}
