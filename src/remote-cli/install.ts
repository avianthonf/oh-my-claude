import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHECKSUMS_FILE, CHECKSUMS_SIG_FILE, sidecarAsset, sidecarTarget, releaseURL } from "./platform.ts";
import { verifyChecksum, verifyMinisign, MINISIGN_PUBKEY } from "./verify.ts";

export const SIDECAR_NAME = "omc-tsnet";

export interface InstallOptions {
	/** oh-my-claude home (`paths().root`); the binary lands in `<root>/bin`. */
	root: string;
	version: string;
	platform?: string;
	arch?: string;
	fetch?: typeof fetch;
	/** Overrides the release base URL (tests, mirrors). */
	base?: string;
	/** Overrides the pinned minisign key (tests only). */
	pubkey?: string;
}

/** Where the sidecar lives once installed; `OMC_TSNET_BIN` wins for dev builds. */
export function sidecarPath(root: string, env: Record<string, string | undefined> = process.env): string {
	return env.OMC_TSNET_BIN || join(root, "bin", SIDECAR_NAME);
}

async function getBytes(f: typeof fetch, url: string): Promise<Buffer> {
	const res = await f(url, { redirect: "follow" });
	if (!res.ok) throw new Error(`download failed: ${url} (${res.status})`);
	return Buffer.from(await res.arrayBuffer());
}

/**
 * Downloads the sidecar for this host, verifies it (minisign over the checksum list, then sha256 of the
 * binary), and installs it atomically under `<root>/bin`. Nothing is written unless both checks pass.
 */
export async function installSidecar(opts: InstallOptions): Promise<string> {
	const target = sidecarTarget(opts.platform ?? process.platform, opts.arch ?? process.arch);
	const asset = sidecarAsset(target);
	const base = releaseURL(opts.version, opts.base);
	const f = opts.fetch ?? fetch;
	const sums = await getBytes(f, `${base}/${CHECKSUMS_FILE}`);
	const sig = await getBytes(f, `${base}/${CHECKSUMS_SIG_FILE}`);
	verifyMinisign(sums, sig.toString("utf8"), opts.pubkey ?? MINISIGN_PUBKEY);
	const sumsText = sums.toString("utf8");
	const binary = await getBytes(f, `${base}/${asset}`);
	verifyChecksum(binary, sumsText, asset);

	const dir = join(opts.root, "bin");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const dest = join(dir, SIDECAR_NAME);
	const tmp = `${dest}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, binary, { mode: 0o755 });
		chmodSync(tmp, 0o755);
		renameSync(tmp, dest);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
	return dest;
}
