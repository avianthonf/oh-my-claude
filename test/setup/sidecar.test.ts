import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sidecarStep, type SidecarDeps, type SidecarExecResult } from "../../src/setup/sidecar.ts";
import { makeContext, type SetupContext, type SetupIo } from "../../src/setup/wizard.ts";

const VERSION = "0.1.0";
const BIN = Buffer.from("fake-omc-tsnet-binary");
const ASSET = "omc-tsnet_darwin_arm64";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keyId = Buffer.from("0123456789abcdef", "hex");
const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const PUBKEY = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
const OTHER = generateKeyPairSync("ed25519");

/** Minisign signature over `msg`; `key` signs with another private key but keeps the pinned key id (bad signature). */
function minisig(msg: Buffer, key = privateKey): string {
	const sig = sign(null, msg, key);
	const comment = "trusted comment: file:x";
	const global = sign(null, Buffer.concat([sig, Buffer.from(comment.slice("trusted comment: ".length))]), key);
	return [
		"untrusted comment: signature from minisign secret key",
		Buffer.concat([Buffer.from("Ed"), keyId, sig]).toString("base64"),
		comment,
		global.toString("base64"),
		"",
	].join("\n");
}

const sums = Buffer.from(`${createHash("sha256").update(BIN).digest("hex")}  ${ASSET}\n`);

/** Mutable fixture switches, reset by each test that changes them. */
const fixture = { base: "", missing: false, badSig: false };
let server: { port?: number; stop(force?: boolean): void };
const roots: string[] = [];

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			if (fixture.missing) return new Response("nope", { status: 404 });
			if (path === `/v${VERSION}/sha256sums.txt`) return new Response(sums);
			if (path === `/v${VERSION}/sha256sums.txt.minisig`) {
				return new Response(minisig(sums, fixture.badSig ? OTHER.privateKey : privateKey));
			}
			if (path === `/v${VERSION}/${ASSET}`) return new Response(BIN);
			return new Response("not found", { status: 404 });
		},
	});
	fixture.base = `http://localhost:${server.port}`;
});

afterAll(() => {
	server.stop(true);
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sidecar-test-"));
	roots.push(dir);
	return dir;
}

function ctxFor(opts: { yes?: boolean; dryRun?: boolean; answers?: boolean[] } = {}) {
	const lines: string[] = [];
	const answers = [...(opts.answers ?? [])];
	const io: SetupIo = {
		print: (l) => lines.push(l),
		interactive: true,
		async ask() {
			return answers.shift() ?? false;
		},
	};
	const changes: string[] = [];
	const ctx: SetupContext = makeContext(io, { yes: opts.yes ?? true, dryRun: opts.dryRun ?? false }, changes);
	return { ctx, lines, changes };
}

interface ExecCall {
	cmd: string[];
	cwd: string;
	env: Record<string, string>;
}

function fakeExec(result: SidecarExecResult = { exitCode: 0, stderr: "" }) {
	const calls: ExecCall[] = [];
	const run: SidecarDeps["exec"] = async (cmd, opts) => {
		calls.push({ cmd, cwd: opts.cwd, env: opts.env });
		return result;
	};
	return { calls, run };
}

function deps(root: string, over: Partial<SidecarDeps> = {}): Partial<SidecarDeps> {
	return {
		root,
		version: VERSION,
		platform: "darwin",
		arch: "arm64",
		env: {},
		base: fixture.base,
		pubkey: PUBKEY,
		which: () => null,
		sidecarDir: "/nonexistent-sidecar",
		exec: fakeExec().run,
		...over,
	};
}

test("is skipped when OMC_TSNET_BIN is an executable", async () => {
	const root = tempDir();
	const bin = join(root, "custom-tsnet");
	writeFileSync(bin, "x");
	chmodSync(bin, 0o755);
	const step = sidecarStep(deps(root, { env: { OMC_TSNET_BIN: bin } }));
	expect(await step.isDone(ctxFor().ctx)).toContain("OMC_TSNET_BIN=");
});

test("is skipped when the installed sidecar already exists", async () => {
	const root = tempDir();
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(root, "bin", "omc-tsnet"), "x");
	const step = sidecarStep(deps(root));
	expect(await step.isDone(ctxFor().ctx)).toContain("installed at");
});

test("runs when nothing is installed", async () => {
	const step = sidecarStep(deps(tempDir()));
	expect(await step.isDone(ctxFor().ctx)).toBeNull();
});

test("a good release installs the verified binary and reports the change", async () => {
	const root = tempDir();
	const { ctx, changes } = ctxFor();
	const out = await sidecarStep(deps(root)).run(ctx);
	expect(out).toEqual({ status: "done" });
	const dest = join(root, "bin", "omc-tsnet");
	expect(readFileSync(dest)).toEqual(BIN);
	expect(changes).toEqual([`installed omc-tsnet v${VERSION} for darwin_arm64 at ${dest}`]);
});

test("a missing release fails with the pending-release message and builds nothing without the maintainer opt-in", async () => {
	fixture.missing = true;
	const root = tempDir();
	const exec = fakeExec();
	const out = await sidecarStep(deps(root, { exec: exec.run })).run(ctxFor().ctx);
	fixture.missing = false;
	expect(out.status).toBe("failed");
	if (out.status !== "failed") throw new Error("unreachable");
	expect(out.message).toContain("first release is pending");
	expect(out.message).toContain("OMC_SETUP_BUILD_SIDECAR=1");
	expect(exec.calls).toHaveLength(0);
	expect(existsSync(join(root, "bin"))).toBe(false);
});

test("a bad signature is rejected, nothing is written, and no build runs even with the opt-in", async () => {
	fixture.badSig = true;
	const root = tempDir();
	const sidecarDir = tempDir();
	const exec = fakeExec();
	const env = { OMC_SETUP_BUILD_SIDECAR: "1" };
	const out = await sidecarStep(deps(root, { env, exec: exec.run, which: () => "/usr/bin/go", sidecarDir })).run(
		ctxFor({ answers: [true, true] }).ctx,
	);
	fixture.badSig = false;
	expect(out.status).toBe("failed");
	if (out.status !== "failed") throw new Error("unreachable");
	expect(out.message).toContain("rejected");
	expect(out.message).toContain("nothing was installed");
	expect(exec.calls).toHaveLength(0);
	expect(existsSync(join(root, "bin"))).toBe(false);
});

test("the maintainer fallback runs go build with the release-workflow flags", async () => {
	fixture.missing = true;
	const root = tempDir();
	const sidecarDir = tempDir();
	const exec = fakeExec();
	const env = { OMC_SETUP_BUILD_SIDECAR: "1" };
	const { ctx, changes } = ctxFor({ yes: true });
	const out = await sidecarStep(deps(root, { env, exec: exec.run, which: () => "/usr/bin/go", sidecarDir })).run(ctx);
	fixture.missing = false;
	const dest = join(root, "bin", "omc-tsnet");
	expect(out).toEqual({ status: "done" });
	expect(exec.calls).toEqual([
		{
			cmd: ["go", "build", "-trimpath", "-ldflags", "-s -w", "-o", dest, "."],
			cwd: sidecarDir,
			env: expect.objectContaining({ CGO_ENABLED: "0" }),
		},
	]);
	expect(changes).toEqual([`built omc-tsnet from sidecar/ (unsigned, maintainer fallback) at ${dest}`]);
});

test("the maintainer fallback is not offered without go on PATH", async () => {
	fixture.missing = true;
	const root = tempDir();
	const exec = fakeExec();
	const env = { OMC_SETUP_BUILD_SIDECAR: "1" };
	const out = await sidecarStep(deps(root, { env, exec: exec.run, which: () => null, sidecarDir: tempDir() })).run(ctxFor().ctx);
	fixture.missing = false;
	expect(out.status).toBe("failed");
	if (out.status !== "failed") throw new Error("unreachable");
	expect(out.message).toContain("OMC_SETUP_BUILD_SIDECAR=1");
	expect(exec.calls).toHaveLength(0);
});

test("a dry run writes nothing", async () => {
	const root = tempDir();
	const out = await sidecarStep(deps(root)).run(ctxFor({ dryRun: true }).ctx);
	expect(out.status).toBe("skipped");
	expect(existsSync(join(root, "bin"))).toBe(false);
});
