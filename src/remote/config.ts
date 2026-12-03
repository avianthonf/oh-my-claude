import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

/** `$OMC_HOME/remote.json`: persisted remote-access settings. Hashes only; plaintext tokens are shown once. */
export interface RemoteConfig {
	enabled: boolean;
	hostname: string;
	allow: string[];
	allowMode: "enforce" | "report";
	tailnetBearerHash?: string;
	tailnetUsers: string[];
	tailnetTags: string[];
	/** Extra tool names hidden from remote MCP clients; default tools ignore this. Read per request. */
	disabledTools: string[];
}

export const DEFAULT_ALLOW = ["160.79.104.0/21"];

export function defaultRemote(): RemoteConfig {
	return {
		enabled: false,
		hostname: "oh-my-claude",
		allow: [...DEFAULT_ALLOW],
		allowMode: "enforce",
		tailnetUsers: [],
		tailnetTags: [],
		disabledTools: [],
	};
}

export function remotePath(root: string): string {
	return join(root, "remote.json");
}

/** Reads remote.json, filling defaults for missing fields. A missing file yields the defaults. */
export function readRemote(root: string): RemoteConfig {
	const file = remotePath(root);
	if (!existsSync(file)) return defaultRemote();
	const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RemoteConfig>;
	return { ...defaultRemote(), ...raw };
}

/** Writes remote.json atomically with mode 0600. */
export function writeRemote(root: string, cfg: RemoteConfig): void {
	const file = remotePath(root);
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(cfg, null, "\t")}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, file);
}

/** Generates a tailnet bearer token, stores only its SHA-256 in remote.json, and returns the plaintext once. */
export function issueTailnetToken(root: string): string {
	const token = randomBytes(32).toString("base64url");
	const cfg = readRemote(root);
	cfg.tailnetBearerHash = sha256Hex(token);
	writeRemote(root, cfg);
	return token;
}

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Constant-time equality for two equal-length hex or text digests. */
export function safeEqual(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

/** Checks a presented tailnet bearer against remote.json's stored hash. */
export function tailnetTokenValid(cfg: RemoteConfig, presented: string): boolean {
	if (!cfg.tailnetBearerHash || !presented) return false;
	return safeEqual(sha256Hex(presented), cfg.tailnetBearerHash);
}
