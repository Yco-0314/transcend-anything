# Security policy

## Report a vulnerability

Use **Security and quality → Report a vulnerability** when private reporting is enabled on the GitHub repository. For a source checkout or preview tarball, contact the maintainer through the channel where you received it. Use a public issue only to request a private contact. [GitHub’s private reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)

Include the TA version or commit, Node.js version, operating system and architecture, affected command, observed behavior, and a minimal sanitized reproduction. Omit credentials and sensitive inputs from the report. Send vulnerability details through the private reporting channel.

## Supported fixes and advisories

The latest published TA preview receives security fixes. Include the deployed tarball digest and version when reporting a problem. Maintainers reproduce reports privately, determine which versions are affected, and coordinate a patched release and advisory with the reporter. The advisory identifies affected versions, the fixed version or mitigation, and any operator action required. Validate the installed package and its release provenance when taking an update.

## Local execution and data

- TA's built-in artifact observers inspect explicitly selected local inputs. JavaScript input is compiled for syntax without running the application. Binary, archive, and saved HAR results cover the bounded metadata described by each capability. Treat partial or unrecognized observations as incomplete evidence.
- Review code candidates, archived projectors, executable engine workers, and coding artifacts before using them. Coding artifacts run in a separate Node process with permissions and time limits. Use operating-system isolation when testing unfamiliar code.
- Explicit `--codex` modes pass development evidence to the configured Codex CLI. Review the content and the service permissions before selecting that mode.
- Run archives, Git bundles, and older imported histories can contain source, artifact observations, workflow inputs, outputs, and human feedback. Apply the same access controls as for the original data. Obtain expected SHA-256 digests and bundles through a trusted channel.
- The screened-input command stores fields produced by an explicit allowlist. Review permitted category values and protect the original input file separately. Workflow rules return suggestions for the caller to review before applying a downstream change.
