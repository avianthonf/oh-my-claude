import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * omp 19.3.0 has no settings get/set route for an external caller: `/settings` is a TUI screen. Settings are
 * therefore read and written in omp's global config file. Changes reach omp processes started afterwards only.
 */
export const OMP_CONFIG_PATH = join(homedir(), ".omp", "agent", "config.yml");

export interface SettingsRequest {
	get?: string[];
	set?: Record<string, unknown>;
}

export interface SettingsResult {
	get: Record<string, unknown>;
	set: { key: string; value: unknown }[];
	restartRequired: boolean;
	note?: string;
}

type Mapping = Record<string, unknown>;

const RESTART_NOTE =
	"written to config.yml: omp processes started later pick it up; already running sessions keep their current values";

export function readConfig(path: string = OMP_CONFIG_PATH): Mapping {
	if (!existsSync(path)) return {};
	const parsed: unknown = Bun.YAML.parse(readFileSync(path, "utf8"));
	if (parsed === null || parsed === undefined) return {};
	if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path} is not a YAML mapping`);
	return parsed as Mapping;
}

/** Writes via a temp file and rename so a crash never leaves a half-written config. */
export function writeConfig(cfg: Mapping, path: string = OMP_CONFIG_PATH): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.omc-tmp`;
	writeFileSync(tmp, Bun.YAML.stringify(cfg, null, 2) + "\n");
	renameSync(tmp, path);
}

function splitKey(key: string): string[] {
	const parts = key.split(".");
	if (parts.length === 0 || parts.some((p) => p.length === 0)) throw new Error(`invalid setting key ${JSON.stringify(key)}`);
	return parts;
}

export function getSetting(cfg: Mapping, key: string): unknown {
	let node: unknown = cfg;
	for (const part of splitKey(key)) {
		if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
		node = (node as Mapping)[part];
	}
	return node;
}

/** Sets a dotted key, creating intermediate mappings. Refuses to replace a scalar on the path. */
export function setSetting(cfg: Mapping, key: string, value: unknown): void {
	const parts = splitKey(key);
	let node: Mapping = cfg;
	for (const part of parts.slice(0, -1)) {
		const next = node[part];
		if (next === undefined || next === null) {
			node[part] = {};
		} else if (typeof next !== "object" || Array.isArray(next)) {
			throw new Error(`setting ${key}: ${part} is not a mapping`);
		}
		node = node[part] as Mapping;
	}
	node[parts[parts.length - 1] as string] = value;
}

/** Applies a get/set request to the config file; `restartRequired` is true whenever anything was written. */
export function applySettings(req: SettingsRequest | undefined, path: string = OMP_CONFIG_PATH): SettingsResult {
	const cfg = readConfig(path);
	const set: SettingsResult["set"] = [];
	for (const [key, value] of Object.entries(req?.set ?? {})) {
		setSetting(cfg, key, value);
		set.push({ key, value });
	}
	if (set.length > 0) writeConfig(cfg, path);
	const get: Record<string, unknown> = {};
	for (const key of req?.get ?? []) get[key] = getSetting(cfg, key);
	return set.length > 0 ? { get, set, restartRequired: true, note: RESTART_NOTE } : { get, set, restartRequired: false };
}
