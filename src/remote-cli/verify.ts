import {
	createHash,
	createPublicKey,
	timingSafeEqual,
	verify as cryptoVerify,
	type KeyObject,
} from "node:crypto";

/**
 * Minisign public key (base64 of the second line of the `.pub` file) that signs sidecar release checksums.
 * Left empty on purpose: verification refuses to run until the README release step fills it in.
 */
export const MINISIGN_PUBKEY = "";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PUBKEY_LEN = 42; // "Ed" + 8-byte key id + 32-byte key
const SIG_LEN = 74; // "Ed"|"ED" + 8-byte key id + 64-byte signature
const GLOBAL_SIG_LEN = 64;
const TRUSTED_PREFIX = "trusted comment: ";

interface Minisig {
	alg: "Ed" | "ED";
	keyId: Buffer;
	sig: Buffer;
	trusted: string;
	global: Buffer;
}

function ed25519Key(raw: Buffer): KeyObject {
	return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

function parsePubkey(b64: string): { keyId: Buffer; key: Buffer } {
	const buf = Buffer.from(b64.trim(), "base64");
	if (buf.length !== PUBKEY_LEN || buf.subarray(0, 2).toString("latin1") !== "Ed") {
		throw new Error("MINISIGN_PUBKEY is malformed");
	}
	return { keyId: buf.subarray(2, 10), key: buf.subarray(10, 42) };
}

function parseSignature(text: string): Minisig {
	const lines = text.split(/\r?\n/);
	const sigLine = lines[1]?.trim() ?? "";
	const trustedLine = lines[2] ?? "";
	const globalLine = lines[3]?.trim() ?? "";
	const sigBuf = Buffer.from(sigLine, "base64");
	if (sigBuf.length !== SIG_LEN) throw new Error("signature file is malformed");
	const alg = sigBuf.subarray(0, 2).toString("latin1");
	if (alg !== "Ed" && alg !== "ED") throw new Error("signature file has an unknown algorithm");
	if (!trustedLine.startsWith(TRUSTED_PREFIX)) throw new Error("signature file has no trusted comment");
	const global = Buffer.from(globalLine, "base64");
	if (global.length !== GLOBAL_SIG_LEN) throw new Error("signature file is malformed");
	return {
		alg,
		keyId: sigBuf.subarray(2, 10),
		sig: sigBuf.subarray(10, 74),
		trusted: trustedLine.slice(TRUSTED_PREFIX.length),
		global,
	};
}

/**
 * Verifies a minisign signature over `message`. Throws unless the signature was made by `pubkeyB64`
 * (key id and signature both checked) and the trusted comment is covered by the global signature.
 */
export function verifyMinisign(message: Buffer, signatureText: string, pubkeyB64: string = MINISIGN_PUBKEY): void {
	if (!pubkeyB64.trim()) throw new Error("MINISIGN_PUBKEY is not set; refusing to verify the sidecar release");
	const pub = parsePubkey(pubkeyB64);
	const sig = parseSignature(signatureText);
	if (!timingSafeEqual(sig.keyId, pub.keyId)) throw new Error("signature was made by a different key");
	const data = sig.alg === "ED" ? createHash("blake2b512").update(message).digest() : message;
	const key = ed25519Key(pub.key);
	if (!cryptoVerify(null, data, key, sig.sig)) throw new Error("minisign signature is invalid");
	const globalData = Buffer.concat([sig.sig, Buffer.from(sig.trusted, "utf8")]);
	if (!cryptoVerify(null, globalData, key, sig.global)) throw new Error("minisign trusted comment signature is invalid");
}

export function sha256Hex(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

/** Finds `asset`'s digest in a `sha256sum`-format file (`<hex>  <name>` per line). */
export function checksumFor(sums: string, asset: string): string {
	for (const line of sums.split(/\r?\n/)) {
		const m = /^([0-9a-f]{64})[ *]+(.+)$/i.exec(line.trim());
		if (m && m[2] === asset) return m[1]!.toLowerCase();
	}
	throw new Error(`no checksum listed for ${asset}`);
}

/** Refuses unless `binary` hashes to the digest `sums` lists for `asset`. */
export function verifyChecksum(binary: Buffer, sums: string, asset: string): void {
	const want = Buffer.from(checksumFor(sums, asset));
	const got = Buffer.from(sha256Hex(binary));
	if (!timingSafeEqual(want, got)) throw new Error(`sha256 mismatch for ${asset}`);
}
