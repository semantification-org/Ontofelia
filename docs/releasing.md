# Cutting a release

A release is produced by CI from a `v*` tag on `main`. The tag is the only manual
step after the preparation below; building the native reasoner binaries for each
platform, writing the release notes and publishing the GitHub Release are done by
`.github/workflows/reasoner-build.yml`.

## Before tagging

1. `main` is green (CI and the secret scan).
2. Every workspace `package.json` (`apps/*`, `packages/*`) carries the version you
   are about to tag. The product version is also written in these places:
   - `apps/cli/src/index.ts` (`.version(...)`)
   - `apps/gateway/src/routes/system.ts` (the `version` of `/api/status` and `/api/version`)
   - `install.sh` and `install.ps1` (the fallback `VERSION`)
   - `docs/api.md` (the response examples)
   - `packages/disk-store/Cargo.toml` and its `Cargo.lock` entry
   - the README banner

   Find leftovers with `git grep -n '<old version>' -- ':!pnpm-lock.yaml' ':!CHANGELOG.md'`.
3. `CHANGELOG.md` has a section `## [X.Y.Z] - YYYY-MM-DD` for the version, dated the
   day you tag, and an empty `## [Unreleased]` above it. Preview the release notes
   exactly as they will be published:

   ```bash
   node scripts/extract-changelog.mjs X.Y.Z
   ```

   The script exits with status 1 and a message if the section is missing or empty.

## Tagging

```bash
git checkout main && git pull
git tag -a vX.Y.Z -m "Ontofelia vX.Y.Z"
git push origin vX.Y.Z
```

## What CI then does

- Builds `@ontofelia/reasoner` from `packages/reasoner/src/lib.rs` on Linux and
  Windows and uploads each `.node` binary as a workflow artifact.
- Once both builds succeeded, one `release` job:
  1. compares the tag (without the leading `v`) with the version in
     `apps/cli/package.json` and **fails if they differ**, so a mistyped tag never
     publishes a release;
  2. renders the notes from the matching `CHANGELOG.md` section (a missing or empty
     section also fails the job);
  3. creates the GitHub Release with those notes and both binaries attached.

## If something goes wrong

If the job fails on the version check or the notes, fix the version or the changelog
on `main`, delete the tag (`git push --delete origin vX.Y.Z`), and tag again. Once a
release has been public for any length of time, prefer fixing forward with a patch
version.
