/**
 * Setup step 3: the omc-tsnet sidecar. Done when `OMC_TSNET_BIN` points at an executable or the installed copy exists.
 * Otherwise downloads the signed release for this host. A missing release (404) may fall back to a local `go build`,
 * but only for maintainers (`OMC_SETUP_BUILD_SIDECAR=1`, `go` on PATH, `sidecar/` next to `src/`).
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths } from "../protocol.ts";
import { installSidecar, sidecarPath, SIDECAR_NAME } from "../remote-cli/install.ts";
import { sidecarTarget } from "../remote-cli/platform.ts";
import type { SetupContext, SetupStep, StepOutcome } from "./wizard.ts";

export const BUILD_ENV = "OMC_SETUP_BUILD_SIDECAR";

const NO_RELEASE = /download failed: \S+ \(404\)/;
const REJECTED = /signature|sha256 mismatch|no checksum listed|MINISIGN_PUBKEY|different key/;

export interface SidecarExecResult {
	exitCode: number;
	stderr: string;
}

export interface SidecarDeps {
	/** oh-my-claude state root; the binary lands in `<root>/bin` (matches `remote` commands). */
	root: string;
	/** Release version, no leading `v` (package.json). */
	version: string;
	platform: string;
	arch: string;
	env: Record<string, string | undefined>;
	fetch?: typeof fetch;
	/** Release base URL override (tests, mirrors). */
	base?: string;
	/** Pinned minisign key override (tests only). */
	pubkey?: string;
	/** Resolves a command on PATH; null when absent. */
	which: (cmd: string) => string | null;
	/** Repo `sidecar/` directory used by the maintainer build fallback. */
	sidecarDir: string;
	/** Runs a command; used only for the maintainer build. */
	exec: (cmd: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<SidecarExecResult>;
}

function readPackageVersion(): string {
	const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as { version: string };
	return pkg.version;
}

async function defaultExec(cmd: string[], opts: { cwd: string; env: Record<string, string> }): Promise<SidecarExecResult> {
	const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "ignore", stderr: "pipe" });
	const stderr = await new Response(proc.stderr).text();
	return { exitCode: await proc.exited, stderr };
}

function withDefaults(partial: Partial<SidecarDeps>): SidecarDeps {
	return {
		root: paths().state,
		version: readPackageVersion(),
		platform: process.platform,
		arch: process.arch,
		env: process.env,
		which: (cmd) => Bun.which(cmd),
		sidecarDir: resolve(import.meta.dir, "../../sidecar"),
		exec: defaultExec,
		...partial,
	};
}

/** True when `OMC_TSNET_BIN` names an executable file. */
function envBinaryUsable(env: Record<string, string | undefined>): boolean {
	if (!env.OMC_TSNET_BIN) return false;
	try {
		accessSync(env.OMC_TSNET_BIN, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function sidecarStep(partial: Partial<SidecarDeps> = {}): SetupStep {
	const d = withDefaults(partial);
	const dest = join(d.root, "bin", SIDECAR_NAME);

	return {
		id: "sidecar",
		title: "Get the omc-tsnet sidecar",
		required: true,
		async isDone() {
			if (envBinaryUsable(d.env)) return `OMC_TSNET_BIN=${d.env.OMC_TSNET_BIN}`;
			const installed = sidecarPath(d.root, {});
			return existsSync(installed) ? `installed at ${installed}` : null;
		},
		async run(ctx: SetupContext): Promise<StepOutcome> {
			let target: string;
			try {
				target = sidecarTarget(d.platform, d.arch);
			} catch (err) {
				return { status: "failed", message: (err as Error).message };
			}
			const tag = `v${d.version}`;
			const question = `Download the signed Tailscale helper ${SIDECAR_NAME} ${tag} for ${target} from GitHub releases and verify its signature?`;
			if (!(await ctx.confirm(question, true))) {
				return { status: "skipped", reason: "declined the signed download" };
			}

			try {
				const bin = await installSidecar({
					root: d.root,
					version: d.version,
					platform: d.platform,
					arch: d.arch,
					fetch: d.fetch,
					base: d.base,
					pubkey: d.pubkey,
				});
				ctx.changed(`installed ${SIDECAR_NAME} ${tag} for ${target} at ${bin}`);
				return { status: "done" };
			} catch (err) {
				const msg = (err as Error).message;
				if (NO_RELEASE.test(msg)) return fallback(ctx, d, dest, tag, target);
				if (REJECTED.test(msg)) {
					return {
						status: "failed",
						message: `the signed ${SIDECAR_NAME} ${tag} for ${target} was rejected (${msg}); nothing was installed`,
					};
				}
				return { status: "failed", message: `could not install ${SIDECAR_NAME} ${tag} for ${target}: ${msg}; nothing was installed` };
			}
		},
	};
}

/** After a 404: the maintainer build when available, otherwise a message that no signed release exists yet. */
async function fallback(ctx: SetupContext, d: SidecarDeps, dest: string, tag: string, target: string): Promise<StepOutcome> {
	const noRelease = `no signed release ${tag} exists yet (the first release is pending), so ${SIDECAR_NAME} cannot be downloaded for ${target}`;
	const available = d.env[BUILD_ENV] === "1" && d.which("go") !== null && existsSync(d.sidecarDir);
	if (!available) {
		return {
			status: "failed",
			message: `${noRelease}. Maintainers can build it from sidecar/ by setting ${BUILD_ENV}=1 (needs go on PATH).`,
		};
	}
	const question = `No signed release ${tag} exists yet. Build ${SIDECAR_NAME} for ${target} from sidecar/ with go instead (unsigned, maintainer fallback)?`;
	if (!(await ctx.confirm(question, false))) {
		return { status: "failed", message: `${noRelease}; the local build was declined` };
	}
	mkdirSync(join(d.root, "bin"), { recursive: true, mode: 0o700 });
	const env: Record<string, string> = { CGO_ENABLED: "0" };
	for (const [k, v] of Object.entries(d.env)) if (v !== undefined && k !== "CGO_ENABLED") env[k] = v;
	const res = await d.exec(["go", "build", "-trimpath", "-ldflags", "-s -w", "-o", dest, "."], { cwd: d.sidecarDir, env });
	if (res.exitCode !== 0) {
		return { status: "failed", message: `go build of ${SIDECAR_NAME} failed (exit ${res.exitCode}): ${res.stderr.trim()}` };
	}
	ctx.changed(`built ${SIDECAR_NAME} from sidecar/ (unsigned, maintainer fallback) at ${dest}`);
	return { status: "done" };
}
