import { isIP } from "node:net";

/** Parses an IPv4 or IPv6 address into a BigInt and its bit width. Null when not an IP literal. */
function ipToBig(ip: string): { value: bigint; bits: number } | null {
	const family = isIP(ip);
	if (family === 4) {
		const parts = ip.split(".").map(Number);
		return { value: parts.reduce((acc, p) => (acc << 8n) | BigInt(p), 0n), bits: 32 };
	}
	if (family === 6) {
		const [head, tail] = ip.split("::");
		const left = head ? head.split(":") : [];
		const right = tail !== undefined && tail ? tail.split(":") : [];
		const fill = Array(8 - left.length - right.length).fill("0");
		const groups = [...left, ...fill, ...right];
		return { value: groups.reduce((acc, g) => (acc << 16n) | BigInt(Number.parseInt(g || "0", 16)), 0n), bits: 128 };
	}
	return null;
}

/** Whether `ip` lies inside `cidr` (or equals it, for a bare address). Mixed families never match. */
export function ipInCidr(ip: string, cidr: string): boolean {
	const [net, prefixText] = cidr.split("/");
	const addr = ipToBig(ip);
	const base = ipToBig(net ?? "");
	if (!addr || !base || addr.bits !== base.bits) return false;
	const prefix = prefixText === undefined ? base.bits : Number(prefixText);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > base.bits) return false;
	const shift = BigInt(base.bits - prefix);
	return addr.value >> shift === base.value >> shift;
}

/** Whether `ip` is inside any allowed CIDR. */
export function ipAllowed(ip: string, allow: string[]): boolean {
	return allow.some(cidr => ipInCidr(ip, cidr));
}

/** Rejects anything that is not a valid CIDR or bare IP; used by `remote allow` and config loading. */
export function validCidr(cidr: string): boolean {
	const [net, prefixText] = cidr.split("/");
	const base = ipToBig(net ?? "");
	if (!base) return false;
	if (prefixText === undefined) return true;
	const prefix = Number(prefixText);
	return Number.isInteger(prefix) && prefix >= 0 && prefix <= base.bits;
}

export const ALERT_INTERVAL_MS = 60 * 60_000;

/** One alert per key per interval. Keys are client IPs, so a flood cannot turn into a notification flood. */
export class AlertLimiter {
	readonly #last = new Map<string, number>();

	constructor(private readonly intervalMs: number = ALERT_INTERVAL_MS) {}

	/** True when the caller should emit an alert now; records the time when it returns true. */
	allow(key: string, now: number): boolean {
		const last = this.#last.get(key);
		if (last !== undefined && now - last < this.intervalMs) return false;
		this.#last.set(key, now);
		return true;
	}
}
