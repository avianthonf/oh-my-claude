import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isMap, isNode, parseDocument, type Document } from "yaml";
import type { SettingsResult } from "../protocol.ts";

/**
 * omp 19.3.0 has no settings get/set route for an external caller: `/settings` is a TUI screen. Settings are
 * therefore read and written in omp's global config file. Changes reach omp processes started afterwards only.
 */
export const OMP_CONFIG_PATH = join(homedir(), ".omp", "agent", "config.yml");

export interface SettingsRequest {
	get?: string[];
	set?: Record<string, unknown>;
}

const RESTART_NOTE =
	"written to config.yml: omp processes started later pick it up; already running sessions keep their current values";

/** Parses config.yml with the `yaml` package so comments and formatting survive a later write. A missing file is empty. */
export function readConfig(path: string = OMP_CONFIG_PATH): Document {
	const doc = parseDocument(existsSync(path) ? readFileSync(path, "utf8") : "");
	if (doc.errors.length > 0) throw new Error(`${path}: ${doc.errors[0]?.message}`);
	if (doc.contents !== null && !isMap(doc.contents)) throw new Error(`${path} is not a YAML mapping`);
	return doc;
}

/** Writes via a temp file and rename so a crash never leaves a half-written config. */
export function writeConfig(doc: Document, path: string = OMP_CONFIG_PATH): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.omc-tmp`;
	writeFileSync(tmp, doc.toString());
	renameSync(tmp, path);
}

function splitKey(key: string): string[] {
	const parts = key.split(".");
	if (parts.length === 0 || parts.some((p) => p.length === 0)) throw new Error(`invalid setting key ${JSON.stringify(key)}`);
	return parts;
}

export function getSetting(doc: Document, key: string): unknown {
	const node = doc.getIn(splitKey(key), true);
	return isNode(node) ? node.toJSON() : node;
}

/** Sets a dotted key, creating intermediate mappings. Refuses to replace a non-mapping on the path. */
export function setSetting(doc: Document, key: string, value: unknown): void {
	const parts = splitKey(key);
	for (let i = 1; i < parts.length; i++) {
		const node = doc.getIn(parts.slice(0, i), true);
		if (node !== undefined && !isMap(node)) throw new Error(`setting ${key}: ${parts.slice(0, i).join(".")} is not a mapping`);
	}
	doc.setIn(parts, value);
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
