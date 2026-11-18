# Contributing to Transcend Anything

## Set up a checkout

Use Node.js 24.22.1 and Git. The installed CLI uses Node built-ins. The source build adds TypeScript through `npm ci`.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
node src/cli.ts analyze fixtures/development/named-import
node src/cli.ts artifact-capabilities
```

The workflow in `.github/workflows/verify-package.yml` uses macOS and both ARM64 and x64 Linux runners. Run the checks below on your host when changing a platform-specific path.

## Propose a change

Use a GitHub issue for reproducible bugs and substantial design proposals. A maintainer reviews the proposed behavior and the evidence needed for acceptance. For a pull request, describe the behavior that changes, how to reproduce it, and which checks you ran. Add small, synthetic fixtures when the existing cases cannot exercise a regression. Preserve the independence of development, protected, and held-out cohorts when changing an evaluator or candidate-selection policy. Document the origin and applicable license of any proposed external material. [Provenance](PROVENANCE.md)

Use a separate clone to test commands that activate, roll back, or import Git-backed state. Worktrees of the same clone share the underlying Git refs. Keep generated run directories, private source, credentials, live case labels, and operator feedback out of contributions. [Security policy](SECURITY.md)

## Verify a release candidate

Build a tarball once and verify the exact file in a clean consumer.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm pack --dry-run
package="$(npm pack --json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[0].filename')"
npm run verify:package -- "./$package"
```

Review the pack listing for the CLI, fixtures, license, provenance, and release notes. Keep the tarball and verification report together so maintainers can identify the tested artifact by SHA-256. The npm manifest selects the `next` tag. Confirm the registry name, version, repository metadata, and private security contact before publication. [Changelog](CHANGELOG.md)

The domain language and compatibility decisions are recorded in [CONTEXT.md](CONTEXT.md) and [Public interfaces](docs/adr/0001-public-interfaces.md). The CI package matrix validates a single digest after two clean builds agree byte for byte.

For official releases, follow the [public release runbook](docs/public-release.md). It covers protected tags, independent signing review, artifact verification, cold install and replay, and upgrade evidence.
