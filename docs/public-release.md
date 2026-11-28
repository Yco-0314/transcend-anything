# Public releases

The preview supports Node.js 24.22.1 and Git on macOS ARM64 and Linux ARM64 or x64. Pin an exact tarball for an existing workspace. Use the package and source identities in `release-evidence.json` when reporting or reproducing an issue.

## Install and replay in a clean workspace

Download all published assets from the same GitHub release into an empty directory. Developer previews include a package, source archive, checksum manifest, build evidence and SBOM. Verify every downloaded artifact listed in the manifest before installing.

```sh
shasum -a 256 -c SHA256SUMS
```

For a release that also includes Sigstore bundles, verify the signed artifacts and signer identity using the commands below. Set `repository`, `tag`, and `commit` to the official repository, release tag, and corresponding source commit.

```sh
repository='OWNER/REPOSITORY'
tag='vX.Y.Z'
commit='FULL_SOURCE_COMMIT'
package="transcend-anything-${tag#v}.tgz"

verify() {
  gh attestation verify "$@" --repo "$repository" \
    --signer-workflow "$repository/.github/workflows/verify-package.yml" \
    --source-ref "refs/tags/$tag" --source-digest "$commit" --deny-self-hosted-runners
}

for asset in "$package" "${package%.tgz}-source.tar.gz" SHA256SUMS; do
  verify "$asset" --bundle provenance.sigstore.json || exit 1
done
shasum -a 256 -c SHA256SUMS || exit 1
verify "$package" --bundle runtime-sbom.sigstore.json \
  --predicate-type https://cyclonedx.org/bom || exit 1
```

From the download directory, install and replay with an empty npm cache and a disposable workspace.

```sh
package="$PWD/$package"
workspace="$(mktemp -d)"
cd "$workspace"
npm install --cache "$workspace/npm-cache" --offline --ignore-scripts --no-save --no-audit --no-fund "$package"
ta="$workspace/node_modules/.bin/ta"
"$ta" --version
"$ta" analyze "$workspace/node_modules/transcend-anything/fixtures/development/named-import"
"$ta" iterate > iteration.json
run_directory="$(node -p 'require("./iteration.json").runDirectory')"
"$ta" replay "$run_directory"
```

The analysis cites a named import with its source byte range. Replay reports `reproduced: true`. To reproduce the installed package acceptance and synthetic coding and workflow checks, unpack the verified source archive and run `node scripts/verify-package.mjs /absolute/path/to/the-verified.tgz` from the source directory. The installation verifier uses the fixtures and tools from that source version and records the package digest, platform, architecture, and check results.

## Prepare and review a release

1. Protect the default branch with review and required checks. Configure an active GitHub tag ruleset for `v*` that limits creation to release maintainers and restricts updates and deletion. Configure the `release-attestation` environment for release tags and an independent required reviewer. The signing job checks that GitHub reports the tag as protected and that the tagged commit is reachable from the default branch. Repository settings enforce who can create tags and approve jobs. [Tag rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) · [Environment protection](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
2. Review the version, changelog, shipped files, provenance record, and compatibility notes before tagging. Use the exact `v<package version>` tag. A local dry run can use a temporary clone and a local tag. Pass the candidate and reviewed default branch commit SHAs to `node scripts/check-public-release.mjs "$tag" "$candidate_commit" "$default_commit"`. A local pass records the version, tag and ancestry checks.
3. Run `Verify installed TA package` on the reviewed commit. GitHub compares two fresh builds and tests the same tarball in clean consumers on macOS ARM64, Linux ARM64 and Linux x64. On the release tag, download the assembled evidence and compare it with the tested package. Enable `TA_ENABLE_RELEASE_ATTESTATIONS` for an approved signing run in the official repository. The hosted signing job checks the package digest and verifies both emitted Sigstore bundles before exporting them.
4. Review the assembled evidence and bundles together. Use the clean-workspace procedure above on a separate host. Record the tested upgrade source, exact candidate digest, and recovery outcome. Attach the verified artifacts from that run when publishing. Use the exact verified tarball if publishing to npm. The manifest selects the `next` dist-tag.
5. Keep previous release assets available for compatible rollbacks. If a release needs withdrawal, identify the affected digest in the release notes or advisory and promote a repaired version under a new tag. Record whether the prior executable or a restored workspace backup is needed for recovery.

## Upgrade and support

The latest preview is the fix target. The documented [CLI and receipt contract](cli-contract.md) identifies which interfaces automation can use across updates. Check the changelog for requalification and migration requirements.

Before changing versions in an active workspace, pause writes and use the [backup and restore runbook](production-operations.md). Verify the current package digest and retain both installers. Restore the backup into a clean test workspace and replay representative cases with the candidate installed. Record the old and new versions, runtime, archive hash, replay result, and any required requalification. To roll back, use the retained compatible executable and verified backup. A fresh replay run provides an upgrade receipt for the deployment. The source archive includes a synthetic rehearsal that installs both tarballs in clean consumers and checks restore, requalification, replay, and rollback.

```sh
node scripts/verify-public-release-upgrade.mjs "$previous_tgz" "$previous_sha256"   "$candidate_tgz" "$candidate_sha256" > upgrade-receipt.json
```

Supply both expected digests from the verified release evidence.

Report ordinary issues using a small sanitized reproduction and the package identity. Use the [private reporting path](../SECURITY.md) for vulnerabilities and the [contribution guide](../CONTRIBUTING.md) for proposals.
