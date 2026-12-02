import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** OAuth state. Every secret is stored as a SHA-256 hex digest; plaintext never reaches disk. */
export interface OAuthState {
	clients: Record<string, { clientName: string; redirectUris: string[]; createdAt: number }>;
	codes: Record<string, { clientId: string; redirectUri: string; codeChallenge: string; scopes: string[]; audience: string; expiresAt: number }>;
	access: Record<string, { familyId: string; clientId: string; scopes: string[]; audience: string; expiresAt: number }>;
	refresh: Record<string, { familyId: string; clientId: string; scopes: string[]; audience: string; idleExpiresAt: number; rotated: boolean }>;
	families: Record<string, { clientId: string; revoked: boolean }>;
	pairing?: { codeHash: string; expiresAt: number; failures: number; lockedUntil?: number };
}

export function emptyOAuthState(): OAuthState {
	return { clients: {}, codes: {}, access: {}, refresh: {}, families: {} };
}

/** One interface behind every backend; state is read and written whole, synchronously (single daemon process). */
export interface OAuthStore {
	read(): OAuthState;
	write(state: OAuthState): void;
}

/** In-memory store for tests. */
export class MemoryStore implements OAuthStore {
	#state: OAuthState = emptyOAuthState();

	read(): OAuthState {
		return structuredClone(this.#state);
	}

	write(state: OAuthState): void {
		this.#state = structuredClone(state);
	}
}

/** `$OMC_HOME/oauth.json`, mode 0600, written atomically. */
export class FileStore implements OAuthStore {
	readonly #file: string;

	constructor(root: string) {
		this.#file = join(root, "oauth.json");
	}

	read(): OAuthState {
		if (!existsSync(this.#file)) return emptyOAuthState();
		return { ...emptyOAuthState(), ...(JSON.parse(readFileSync(this.#file, "utf8")) as Partial<OAuthState>) };
	}

	write(state: OAuthState): void {
		const tmp = `${this.#file}.tmp`;
		writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, this.#file);
	}
}

const KEYCHAIN_SERVICE = "oh-my-claude-oauth";
const KEYCHAIN_ACCOUNT = "state";

/**
 * macOS Keychain via the `security` CLI. The stored document contains only digests, so passing it as an
 * argument does not expose a usable secret.
 */
export class KeychainStore implements OAuthStore {
	read(): OAuthState {
		let out: string;
		try {
			out = execFileSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			return emptyOAuthState();
		}
		return { ...emptyOAuthState(), ...(JSON.parse(out) as Partial<OAuthState>) };
	}

	write(state: OAuthState): void {
		execFileSync(
			"security",
			["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", JSON.stringify(state)],
			{ stdio: "ignore" },
		);
	}
}

/** Keychain on darwin, a 0600 file elsewhere. */
export function defaultStore(root: string): OAuthStore {
	return process.platform === "darwin" ? new KeychainStore() : new FileStore(root);
}
