# Operate TA in a supervised production pilot

The local CLI is intended for explicitly trusted workspaces and owner-reviewed candidates. It supports workflow, data-quality and coding objects. Begin with a dedicated Git repository and an object initialized with `profile: "production"`. Supply at least one protected case and an outcome gate whose `minPairs` and `minAgeMs` reflect the real process. A previously initialized exploration object keeps its ledger. Start a new production-profile object from the approved artifact and independently qualified cases when moving into the pilot.

## Authority and data

Keep write access to the workspace with the responsible operator or a service identity. Have a separate person own protected cases and review feedback before the operator records it and promotes. Record externally authenticated approvals where required by the deployment. TA's receipt records the supplied feedback source, and local Git write access is its trust mechanism. Review unfamiliar executable artifacts in an OS sandbox. Use a reviewed allowlist to screen sensitive declarative inputs before ledger ingestion, including when testing corrections. Secure original inputs, archives and backups with the same access policy. [Security policy](../SECURITY.md)

## Qualify and activate a candidate

Stage a ready trial with a fixed policy. Keep the current release serving while the owner runs representative shadow inputs. Pair the saved outputs with independently reviewed feedback before promotion. The shadow command returns evidence for review. The caller owns any downstream action.

When a reviewer supplies a complete reference output for a data-quality check, compare that reference with both recorded outputs before using the review for promotion. For example, if a record has no account and the reference says to flag the missing account, the arm that flagged it returned the expected result. A successful run that accepted the record returned a different result. Record protected behavior separately in `protectedPass`. For a workflow evaluated by human preference alone, the reviewer can supply an acceptance decision without a reference output.

```sh
ta improvement-stage routing TRIAL_ID rollout-limits.json
ta improvement-shadow routing ROLLOUT_ID ticket:42 screened-input.json
ta improvement-feedback routing RUN_ID reviewed-outcome.json
ta improvement-rollout-status routing
ta improvement-promote routing TRIAL_ID
```

```json
{
  "schemaVersion": 1,
  "minRuns": 20,
  "maxFailedRuns": 0,
  "maxElapsedP95Ms": 500,
  "maxAgeMs": 86400000
}
```

`minRuns` counts distinct successfully executed cohorts within this rollout. The paired outcome gate separately requires independent sources of qualification evidence and a protected improvement. Promotion reruns archived pairs and captures the approved evidence digest. It commits the new release and active selection together. A stale or expired rollout, a failed policy, an unresolved attempt or changed evidence prevents activation. Test and set a workload-specific policy before opening the rollout.

The shadow receipt's elapsed time starts inside the command and includes input reads and durable run writes. It ends before the attempt summary is written. The attempt is reserved first, so a killed process or failed summary leaves an unresolved record. Use process and application logs for errors that occurred before a reservation, caller queue time, and time through process exit. When multiple callers run the same object, serialize rollout changes and retry safe conflicts using the same request ID. While the rollout is open, reusing the ID of a completed attempt with the same input retrieves the recorded run.

Pause the rollout with `ta improvement-pause routing ROLLOUT_ID` and review unresolved attempts with the operator logs. A new rollout starts with a new ID and fresh samples. Use `ta improvement-rollback routing` after activation to return to the approved compatible parent. For an already approved successor, `improvement-restore` remains an explicit operator action. When adopting this version, import or retain the old ledger, read its history with `improvement-status` and requalify the approved release before recording new trials under the new evaluator.

## Observe an active release

`ta improvement-health OBJECT limits.json` reads committed receipts for the active release under the current evaluator and runtime. Provide a workload-specific policy in this format.

```json
{
  "schemaVersion": 1,
  "windowRuns": 100,
  "minRuns": 20,
  "maxFailedRuns": 0,
  "maxExecutionP95Ms": 500
}
```

Exit 0 means the committed window meets the supplied policy. Exit 1 has a JSON report with reasons, including insufficient observations, requalification, or an exceeded budget. Exit 2 means the command could not produce a valid report. The elapsed time is the execution recorded per successful or failed arm, summed for paired runs. It excludes Git persistence, scheduling and invocations without a committed receipt. The sample values above illustrate the contract. Choose service objectives and alerts from end-to-end observations. [CLI contract](cli-contract.md)

If health reports `conflicting-feedback`, use `improvement-status` to identify the review, then compare its reference with the recorded outputs. Use `improvement-correct` to supply the corrected review or withdraw an unreliable reference. Check the active release again after correction. A change in its evaluator or runtime can require a separate requalification. [Review corrections](cli-contract.md#check-an-independent-reference-during-feedback)

## Recover and verify

When a workspace contains a sealed review query, the backup writer includes its receipt, report, manifest and any selected sample in a version 2 bundle. Export checks each recorded proposal's query digest against the bundled Git history and fails if its archive is missing. With no query archives or references it writes the compatible version 1 form.

Restore with `improvement-backup-restore PATH SHA256` and inspect `reviewArchiveCoverage`. A complete restore reports `complete` and an empty `missingReviewQueries` array. A version 1 backup made by an older writer may contain a trial that refers to a separately stored query archive. The new reader restores that ledger and reports `legacy-incomplete`, listing the object IDs and missing SHA-256 values. Recover those archives from the original workspace or a retained copy before making a complete new backup. Keep the original TA package for historical query replay. Restoring verifies the stored prediction groups and their ledger references without running the candidate programs.

1. Pause new writes in the dedicated workspace and call `ta improvement-backup`. Store its SHA-256 and the exact deployed package identity through a separately trusted channel. Retain an off-host copy and retention record.
2. Restore into a clean Git repository with `ta improvement-backup-restore` and the trusted digest. Check expected release IDs, replay recent runs, and check a sealed evidence archive. Use the original runtime for precise replay. Use explicit requalification before executing an older release under a changed evaluator or runtime.
3. Record the time from the last durable receipt to the backup snapshot, the time to verified restoration, and expected lost or in-flight work. Pick an RPO and RTO and test against them on the intended storage, including interruptions near publication.
4. If the active version fails an operational check, pause downstream execution, preserve the evidence, and roll back to a compatible approved revision. Re-enter shadow evaluation before resuming external actions.

The Git bundle has a 96 MiB archive limit and the combined backup has a 256 MiB total limit. Measure actual workspace growth. Admit data, rotate isolated objects and test restores inside those limits. If Git loose-object inspection becomes a repeatable bottleneck, evaluate ordinary packing on a dedicated repository during a quiet window after verifying backup. Concurrent write conflicts require the caller to retry safely or serialize per object. A repeated request key retrieves an existing receipt and does not grant exactly-once execution for external effects.

## Release credentials and ownership

The repository's pinned CI workflow builds twice on clean runners, compares bytes and checks the same package on the declared platform matrix. A tagged candidate stores platform receipts and a runtime SBOM. Use the trusted release environment and verify the same artifact independently before rollout. [Public release procedure](public-release.md) · [OpenSSF criteria](https://www.bestpractices.dev/en/criteria)
