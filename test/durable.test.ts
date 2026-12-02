import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateState } from "../src/durable.ts";

let base: string;
let root: string;
let state: string;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "omc-durable-"));
	root = join(base, "run");
	state = join(base, "state");
	mkdirSync(root, { recursive: true });
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

test("moves legacy remote.json, oauth.json and tsnet from the runtime root once", () => {
	writeFileSync(join(root, "remote.json"), '{"a":1}');
	writeFileSync(join(root, "oauth.json"), "{}");
	mkdirSync(join(root, "tsnet"));
	writeFileSync(join(root, "tsnet", "x"), "x");

	const moved = migrateState({ root, state });

	expect(moved.sort()).toEqual(["oauth.json", "remote.json", "tsnet"]);
	expect(readFileSync(join(state, "remote.json"), "utf8")).toBe('{"a":1}');
	expect(existsSync(join(state, "tsnet", "x"))).toBe(true);
	expect(existsSync(join(root, "remote.json"))).toBe(false);
	expect(existsSync(join(root, "tsnet"))).toBe(false);

	// Second run is a no-op.
	expect(migrateState({ root, state })).toEqual([]);
});

test("skips an entry when the destination already exists", () => {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	writeFileSync(join(state, "remote.json"), "new");
	writeFileSync(join(root, "remote.json"), "old");

	const moved = migrateState({ root, state });

	expect(moved).not.toContain("remote.json");
	expect(readFileSync(join(state, "remote.json"), "utf8")).toBe("new");
	expect(readFileSync(join(root, "remote.json"), "utf8")).toBe("old");
});

test("creates the state root with mode 0700", () => {
	migrateState({ root, state });

	expect(statSync(state).isDirectory()).toBe(true);
	expect(statSync(state).mode & 0o777).toBe(0o700);
});

test("is a no-op beyond creating the root when state equals root", () => {
	writeFileSync(join(root, "remote.json"), "x");

	expect(migrateState({ root, state: root })).toEqual([]);
	expect(existsSync(join(root, "remote.json"))).toBe(true);
});
