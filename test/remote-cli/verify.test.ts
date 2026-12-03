import { afterAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { checksumFor, sha256Hex, verifyChecksum, verifyMinisign } from "../../src/remote-cli/verify.ts";
import { sidecarTarget, sidecarAsset, releaseURL } from "../../src/remote-cli/platform.ts";
import { installSidecar } from "../../src/remote-cli/install.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterAll(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const keyId = Buffer.from("0123456789abcdef", "hex");
const PUBKEY = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
const OTHER = generateKeyPairSync("ed25519");
const OTHER_PUB = Buffer.concat([Buffer.from("Ed"), Buffer.from("ffffffffffffffff", "hex"), OTHER.publicKey.export({ format: "der", type: "spki" }).subarray(-32)]).toString("base64");

/** Builds a minisign signature file, optionally with a different private key or tampered comment. */
function minisig(msg: Buffer, opts: { key?: typeof privateKey; alg?: "Ed" | "ED"; comment?: string } = {}): string {
	const k = opts.key ?? privateKey;
	const data = opts.alg === "ED" ? createHash("blake2b512").update(msg).digest() : msg;
	const sig = sign(null, data, k);
	const comment = opts.comment ?? "trusted comment: file:x";
	const global = sign(null, Buffer.concat([sig, Buffer.from(comment.slice("trusted comment: ".length))]), privateKey);
	return [
		"untrusted comment: signature from minisign secret key",
		Buffer.concat([Buffer.from(opts.alg ?? "Ed"), keyId, sig]).toString("base64"),
		comment,
		global.toString("base64"),
		"",
	].join("\n");
}

const MSG = Buffer.from("a1b2  omc-tsnet_darwin_arm64\n");

test("accepts a valid minisign signature (Ed and prehashed ED)", () => {
	expect(() => verifyMinisign(MSG, minisig(MSG), PUBKEY)).not.toThrow();
	expect(() => verifyMinisign(MSG, minisig(MSG, { alg: "ED" }), PUBKEY)).not.toThrow();
});

test("refuses a bad signature (wrong message, wrong key, tampered trusted comment)", () => {
	expect(() => verifyMinisign(Buffer.from("tampered"), minisig(MSG), PUBKEY)).toThrow();
	expect(() => verifyMinisign(MSG, minisig(MSG, { key: OTHER.privateKey }), PUBKEY)).toThrow();
	expect(() => verifyMinisign(MSG, minisig(MSG, { comment: "trusted comment: file:evil" }).replace("file:evil", "file:x"), PUBKEY)).toThrow();
	expect(() => verifyMinisign(MSG, minisig(MSG), OTHER_PUB)).toThrow(/different key/);
});

test("refuses when MINISIGN_PUBKEY is unset", () => {
	expect(() => verifyMinisign(MSG, minisig(MSG))).toThrow(/MINISIGN_PUBKEY is not set/);
	expect(() => verifyMinisign(MSG, minisig(MSG), "  ")).toThrow(/not set/);
});

test("refuses a bad sha256 and accepts a matching one", () => {
	const bin = Buffer.from("binary-bytes");
	const sums = `${sha256Hex(bin)}  omc-tsnet_linux_amd64\n${"0".repeat(64)}  omc-tsnet_darwin_arm64\n`;
	expect(checksumFor(sums, "omc-tsnet_linux_amd64")).toBe(sha256Hex(bin));
	expect(() => verifyChecksum(bin, sums, "omc-tsnet_linux_amd64")).not.toThrow();
	expect(() => verifyChecksum(Buffer.from("other"), sums, "omc-tsnet_linux_amd64")).toThrow(/mismatch/);
	expect(() => verifyChecksum(bin, sums, "omc-tsnet_linux_arm64")).toThrow(/no checksum/);
});

test("maps host platform/arch to the four release targets", () => {
	expect(sidecarTarget("darwin", "arm64")).toBe("darwin_arm64");
	expect(sidecarTarget("darwin", "x64")).toBe("darwin_amd64");
	expect(sidecarTarget("linux", "x64")).toBe("linux_amd64");
	expect(sidecarTarget("linux", "arm64")).toBe("linux_arm64");
	expect(() => sidecarTarget("win32", "x64")).toThrow(/no omc-tsnet build/);
	expect(() => sidecarTarget("linux", "ia32")).toThrow(/no omc-tsnet build/);
	expect(sidecarAsset("linux_arm64")).toBe("omc-tsnet_linux_arm64");
	expect(releaseURL("1.2.3", "https://example.test/dl/")).toBe("https://example.test/dl/v1.2.3");
});

test("install refuses an unset pubkey and writes nothing", async () => {
	const root = mkdtempSync(join(tmpdir(), "omc-test-"));
	roots.push(root);
	const bin = Buffer.from("sidecar");
	const sums = `${sha256Hex(bin)}  omc-tsnet_linux_amd64\n`;
	const fakeFetch = (async (url: string) => {
		const u = String(url);
		const body = u.endsWith(".minisig") ? minisig(Buffer.from(sums)) : u.endsWith("sha256sums.txt") ? sums : bin;
		return new Response(body);
	}) as typeof fetch;
	await expect(
		installSidecar({ root, version: "1.0.0", platform: "linux", arch: "x64", fetch: fakeFetch, base: "https://x.test" }),
	).rejects.toThrow(/MINISIGN_PUBKEY is not set/);
	expect(() => readFileSync(join(root, "bin", "omc-tsnet"))).toThrow();
});

test("install with a valid signature writes the verified binary", async () => {
	const root = mkdtempSync(join(tmpdir(), "omc-test-"));
	roots.push(root);
	const bin = Buffer.from("sidecar");
	const asset = "omc-tsnet_linux_amd64";
	const sums = `${sha256Hex(bin)}  ${asset}\n`;
	const fakeFetch = (async (url: string) => {
		const u = String(url);
		const body = u.endsWith(".minisig") ? minisig(Buffer.from(sums)) : u.endsWith("sha256sums.txt") ? sums : bin;
		return new Response(body);
	}) as typeof fetch;
	const dest = await installSidecar({ root, version: "1.0.0", platform: "linux", arch: "x64", fetch: fakeFetch, base: "https://x.test", pubkey: PUBKEY });
	expect(readFileSync(dest).toString()).toBe("sidecar");
});
