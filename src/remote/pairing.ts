import { randomInt } from "node:crypto";
import { safeEqual, sha256Hex } from "./config.ts";
import type { OAuthStore } from "./store.ts";

/** 128 short words; a 6-word code carries 42 bits. */
export const PAIR_WORDS = [
	"amber", "anchor", "apple", "arrow", "aspen", "atlas", "autumn", "badger", "bamboo", "barrel",
	"basil", "beacon", "birch", "bison", "blossom", "bramble", "breeze", "bridge", "bronze", "cabin",
	"cactus", "canyon", "cedar", "chapel", "cinder", "clover", "cobalt", "comet", "coral", "cosmos",
	"cotton", "crater", "crystal", "dahlia", "dawn", "delta", "dune", "ember", "falcon", "fern",
	"fjord", "flint", "forest", "frost", "garnet", "glacier", "granite", "harbor", "hazel", "heron",
	"hollow", "indigo", "iris", "island", "ivory", "jasper", "juniper", "kelp", "kestrel", "lagoon",
	"lantern", "larch", "lilac", "linen", "lotus", "lupine", "magnet", "maple", "marble", "meadow",
	"mesa", "meteor", "midnight", "mist", "moss", "nectar", "nickel", "nimbus", "north", "oak",
	"oasis", "ocean", "olive", "onyx", "orbit", "orchid", "otter", "owl", "paddle", "pebble",
	"pepper", "pine", "planet", "plume", "polar", "prairie", "prism", "quartz", "quill", "rain",
	"raven", "reef", "ridge", "river", "robin", "sable", "saddle", "sage", "salmon", "sand",
	"sequoia", "shadow", "silver", "slate", "solar", "sparrow", "spruce", "stone", "storm", "summit",
	"sunset", "thistle", "thunder", "tidal", "timber", "topaz", "tundra", "velvet", "violet", "walnut",
	"willow", "winter", "wren", "yarrow", "zephyr", "zinc", "acorn", "beryl", "cedar", "dusk",
];

export const PAIR_TTL_MS = 10 * 60_000;
export const PAIR_MAX_FAILURES = 5;
export const PAIR_LOCK_MS = 15 * 60_000;

/** Normalizes user input: case-insensitive, words separated by spaces or dashes. */
export function normalizePairing(input: string): string {
	return input.trim().toLowerCase().split(/[\s-]+/).filter(Boolean).join("-");
}

function digest(code: string): string {
	return sha256Hex(normalizePairing(code));
}

/** Generates a one-time pairing code, replacing any previous one, and stores only its digest. */
export function createPairing(store: OAuthStore, now: number): { code: string; expiresAt: number } {
	const words: string[] = [];
	for (let i = 0; i < 6; i++) words.push(PAIR_WORDS[randomInt(PAIR_WORDS.length)]!);
	const code = words.join("-");
	const expiresAt = now + PAIR_TTL_MS;
	const state = store.read();
	state.pairing = { codeHash: digest(code), expiresAt, failures: 0 };
	store.write(state);
	return { code, expiresAt };
}

export type PairingCheck = { ok: true } | { ok: false; reason: "none" | "expired" | "locked" | "wrong"; lockedUntil?: number };

/**
 * Verifies an attempted code. Five failures lock pairing for 15 minutes; a successful check consumes the code.
 * Failures count against the lock even when no code is active, so guessing cannot continue.
 */
export function verifyPairing(store: OAuthStore, attempt: string, now: number): PairingCheck {
	const state = store.read();
	const p = state.pairing;
	if (p?.lockedUntil !== undefined && now < p.lockedUntil) return { ok: false, reason: "locked", lockedUntil: p.lockedUntil };
	if (!p) return { ok: false, reason: "none" };
	if (now > p.expiresAt) {
		delete state.pairing;
		store.write(state);
		return { ok: false, reason: "expired" };
	}
	if (safeEqual(digest(attempt), p.codeHash)) {
		delete state.pairing;
		store.write(state);
		return { ok: true };
	}
	p.failures += 1;
	if (p.failures >= PAIR_MAX_FAILURES) {
		p.lockedUntil = now + PAIR_LOCK_MS;
		p.failures = 0;
		store.write(state);
		return { ok: false, reason: "locked", lockedUntil: p.lockedUntil };
	}
	store.write(state);
	return { ok: false, reason: "wrong" };
}

