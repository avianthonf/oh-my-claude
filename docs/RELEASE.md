# Cutting a release

The sidecar (`omc-tsnet`) ships as signed GitHub release assets. `oh-my-claude setup` (and `remote setup`) downloads the asset for the host, checks the minisign signature over `sha256sums.txt` against the public key pinned in `src/remote-cli/verify.ts`, then checks the binary's sha256. Until a release exists, the sidecar can only be built locally (maintainers: `OMC_SETUP_BUILD_SIDECAR=1 oh-my-claude setup`, needs Go).

The order matters: the pinned public key must be committed before the tag, because the tagged code is what users install.

## One-time: the signing key (Af, in person)

```sh
nix shell nixpkgs#minisign -c minisign -G -p minisign.pub -s ~/.minisign/oh-my-claude.key
```

Pick a strong password. Keep `~/.minisign/oh-my-claude.key` offline-backed-up. Never commit it.

## Pin the public key

`minisign.pub` has two lines; the second is the key. Put that string into `MINISIGN_PUBKEY` in `src/remote-cli/verify.ts`, then:

```sh
nix shell nixpkgs#bun -c sh -c 'bunx tsc --noEmit -p . && bun test'
git add src/remote-cli/verify.ts
git commit -m "release: pin minisign public key"
```

## Repository secrets (read by .github/workflows/release.yml)

```sh
gh secret set MINISIGN_SECRET_KEY -R avianthonf/oh-my-claude < ~/.minisign/oh-my-claude.key
gh secret set MINISIGN_PASSWORD -R avianthonf/oh-my-claude     # paste the password at the prompt
```

## Tag and push

The tag must equal `v` + the `version` in package.json (the installer downloads `releases/download/v<version>`).

```sh
git push origin main
git tag -a v0.1.0 -m "oh-my-claude v0.1.0"
git push origin v0.1.0
gh run watch -R avianthonf/oh-my-claude     # the release workflow builds 4 targets, signs, uploads
```

## Check the release

```sh
gh release view v0.1.0 -R avianthonf/oh-my-claude   # 4 omc-tsnet_* assets, sha256sums.txt, sha256sums.txt.minisig
curl -fsSLO https://github.com/avianthonf/oh-my-claude/releases/download/v0.1.0/sha256sums.txt
curl -fsSLO https://github.com/avianthonf/oh-my-claude/releases/download/v0.1.0/sha256sums.txt.minisig
nix shell nixpkgs#minisign -c minisign -V -p minisign.pub -m sha256sums.txt
```

Then the release gate (SPEC §7): a fresh install following only the README.

## Later releases

Bump `version` in package.json, commit, then tag `v<version>` as above. The key and secrets stay.
