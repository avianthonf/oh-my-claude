/** Sidecar release targets and release URLs. Assets are named `omc-tsnet_<goos>_<goarch>`, matching the release workflow. */

export const SIDECAR_TARGETS = ["darwin_arm64", "darwin_amd64", "linux_amd64", "linux_arm64"] as const;
export type SidecarTarget = (typeof SIDECAR_TARGETS)[number];

/** GitHub release download base; `OMC_RELEASE_BASE` overrides it (mirrors, forks, local tests). */
export const RELEASE_BASE = "https://github.com/avianthonf/oh-my-claude/releases/download";

export const CHECKSUMS_FILE = "sha256sums.txt";
export const CHECKSUMS_SIG_FILE = "sha256sums.txt.minisig";

/** Maps Node's `process.platform`/`process.arch` to a sidecar asset name; throws on unsupported hosts. */
export function sidecarTarget(platform: string, arch: string): SidecarTarget {
	const goos = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
	const goarch = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : undefined;
	if (!goos || !goarch) throw new Error(`no omc-tsnet build for ${platform}/${arch}`);
	const target = `${goos}_${goarch}` as SidecarTarget;
	if (!SIDECAR_TARGETS.includes(target)) throw new Error(`no omc-tsnet build for ${platform}/${arch}`);
	return target;
}

export function sidecarAsset(target: SidecarTarget): string {
	return `omc-tsnet_${target}`;
}

/** Release directory URL for `version` (package.json version, no leading `v`). */
export function releaseURL(version: string, base = process.env.OMC_RELEASE_BASE ?? RELEASE_BASE): string {
	return `${base.replace(/\/+$/, "")}/v${version}`;
}
