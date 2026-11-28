# TA CLI contract

## Discover commands

```sh
ta --help
ta help improvement-run
ta improvement-run --help
ta --version
```

Help is human-readable and goes to standard output. `ta --version` returns the installed package version as one line. The same commands work from a source checkout with `node src/cli.ts` in place of `ta`. Help and version work before TA opens a workspace. For commands that use a specific workspace, pass `ta --workspace <directory> <command>`.

## Decide whether a noisy measurement warrants a correction

Run `node examples/measurement-demo.mjs` for a working example with no external data. It exports timestamps through Node's UTC string formatter, measures the lost milliseconds against a source clock, corrects a later JSON record and checks the delivered record. The last input has unknown provenance and receives a review decision.

```sh
ta measurement-calibrate training.json
ta measurement-decide case.json CAL_DIR CAL_SHA
ta measurement-decide case.json CAL_DIR CAL_SHA --intake intake.json TRUSTED_INTAKE_SHA
ta measurement-review DECISION_DIR DECISION_SHA reference.json
ta measurement-update-from-review CAL_DIR CAL_SHA REVIEW_DIR REVIEW_SHA
ta measurement-replay CAL_DIR CAL_SHA
ta measurement-replay DECISION_DIR DECISION_SHA
ta measurement-review-replay REVIEW_DIR REVIEW_SHA
```

Training uses `schemaVersion: 1`, a `unit`, a nonnegative `margin` and an array of `observations`. Each row contains the signed integer `measured` and independently determined `reference`, plus `targetSha256`, `profileSha256` and `evidenceSha256`. Identify the acquisition chain with the profile digest. Bind its source, instrument, configuration and version as known at intake. An undocumented instrument change can invalidate its earlier measurements. The empirical lower and upper errors are the minimum and maximum of measured minus reference within each profile. The margin expands both ends. Future errors can exceed these bounds. Choose a margin and qualify it on separate sources before deploying it.

A case supplies `schemaVersion: 1`, the same `unit`, a target and observation evidence digest, `profileSha256`, `measured` and a nonnegative `tolerance`. Use null for an unavailable profile or measurement. For example, if recorded errors span +10 to +15 ms, a reading of +30 ms with zero margin implies +15 to +20 ms under that calibration. With tolerance 20 ms TA returns `keep`. It returns `review` for an unknown profile, a missing reading, an interval that straddles a decision boundary, or an interval too wide for one correction. Otherwise `increase` or `decrease` carries a signed integer adjustment equal to the negative floor of the interval midpoint. The caller applies any approved change. No media or target file is modified by the CLI.

Use `--intake` when a separate acquisition record identifies which instrument produced a reading. Supply the expected SHA-256 of the exact manifest bytes from a trusted source. The manifest has `schemaVersion: 1`, the case's `unit`, and up to 4,096 `observations` (2 MiB total). Each row supplies `targetSha256`, a unique `evidenceSha256`, the integer `measured` value, and the recorded `profileSha256`. A matching row can supply a missing profile. A conflicting claim, missing observation, or changed reading yields review and prevents using that decision to train a profile. An invalid digest, duplicate evidence identity or incompatible unit is an input error. The decision archive embeds the intake record for replay. Check the issuer's own evidence separately when its record may also be incorrect.

Review takes `schemaVersion: 1`, `unit`, `targetSha256`, the independent `reference` and its `evidenceSha256`. To verify a delivery, include `outcome` with signed integer `residual`, boolean `unchanged` and `contentPreserved`, and a separate `evidenceSha256`. The decision, reference and delivery must identify distinct evidence. Bind these digests to the actual measurement and independent observation in your acquisition system. Review reports decision classification, predicted residual and observed delivery separately. A deferred decision is retained as such. With no measured outcome, delivery is `unobserved`.

An eligible review emits `observation.json`. `measurement-update-from-review` verifies that complete review before passing its observation to calibration. The update records the receipt digest plus both original observation identities. Preserve the review archive to inspect its source evidence. For independently prepared batches, use `ta measurement-update CAL_DIR CAL_SHA additional-training.json` with the original unit and margin and at least one new row. Reusing a calibration target or evidence is rejected. Calibration, decisions and reviews replay from their own directories after earlier run directories are removed.

The initial batch may be empty. Calibration allows 4,096 observations total across the initial packet and up to 64 updates, with 2 MiB per training packet and 8 MiB total. Case and reference packets are limited to 16 KiB. Input measurements, references, tolerances and margins have magnitude at most one billion units. Reported delivery residuals may reach five billion units.

## Reconstruct a binary field mapping

A word-processing function can move bit 31 to bit 7. An image workflow can move a pixel to a different position. When you can supply inputs to an opaque, deterministic system and observe its outputs, TA can identify which input each binary output copies or inverts, including repeated inputs and constant outputs. Each position has two states. An output that combines several inputs can contradict this model. Audit the inferred mapping on fresh inputs before using it.

```sh
ta field-map-plan task.json
ta field-map-observe PLAN_DIR PLAN_SHA measurements.json
ta field-map-audit IDENTIFIED_DIR IDENTIFIED_SHA fresh-checks.json
ta field-map-replay AUDIT_DIR AUDIT_SHA
```

Supply `schemaVersion: 1`, `targetSha256`, ordered lists `inputs` and `outputs` of distinct field names, a nonnegative integer `budget`, and `observations`. Each observation is an object with compact strings `input` and `output` containing one `0` or `1` per declared position. Choose a target identity that binds the object and configuration being measured. Each submitted response, including a repeat, costs one acquisition query. TA returns the input strings in `queries`; run them against that same target. Submit an observation packet with the schema version, target digest and measurements in the requested order. A prefix of a requested batch is valid. External measurements and the target identity are supplied by the caller.

The planner groups input fields that still explain the same observed values up to inversion. It assigns distinct binary codes within each viable group and can test all output fields in parallel. With no data, one all-zero observation establishes polarity. The plan's `requiredQueries` is the minimum worst-case number of additional whole-vector queries under this field model with freely selectable inputs. An output with `k` surviving rules requires at least ⌈log₂ k⌉ binary answers in the worst case. The batch distinguishes every surviving group within the maximum of these bounds. When budget is short, the plan returns an affordable prefix. A rule names its source and `inverted` flag; a null source represents zero before inversion.

Audit requires a unique rule for every output and independent input vectors distinct from all acquisition rows and from each other in that audit. It reports matched and checked counts, plus the first differing input, predicted and measured outputs, and affected fields. An input label or digest cannot establish that a measurement came from an independent source. The receipt binds the supplied evidence; verification of the target environment belongs to the caller. Confirmed results apply to the checked inputs. A timed-out or inaccessible target remains unevaluated.

Limits are 1–256 fields per side, up to 4,096 paid acquisition queries and 8,192 rows per audit. Inputs and checks are bounded to 8 MiB each. Write separate audit receipts for larger disjoint batches. Each archive embeds its task and prior responses, and replay recomputes the plan or audit from those files without executing the target.

### Choose future measurements from audited maps

`ta field-map-catalog audits.json` takes `{"schemaVersion":1,"audits":[{"directory":"previous/audit","receiptSha256":"…"}]}`. Directories resolve relative to the manifest. Supply 1–32 distinct confirmed audit receipts with the same ordered input and output field names, up to 32 MiB of archived source evidence in total. TA replays each audit, groups identical rules into one candidate, and rejects conflicting models for one target. The report links each model to its source receipts and their acquisition and audit counts.

Give the resulting `catalog.json` to `ta probe-policy` and check the policy before use. Each probe ID is the actual binary input to measure. Its unit cost represents one target query. The catalog contains a separating set of inputs for the supported field rules and up to 128 additional deterministic inputs. `models.json` gives the rules corresponding to the candidate IDs. A new object can agree on a selected probe while behaving differently elsewhere. Check the chosen map on fresh measurements before adopting it. Copy the catalog archive to another directory and run `ta field-map-catalog-replay DIR RECEIPT_SHA` to rederive its models, predictions and lineage from its embedded parent evidence.

Add `--synthesize-marker` to search explicitly for one measurement that distinguishes every audited map. The `singleProbe` report gives the binary input when found. If the original vectors provide no witness, TA solves the pairwise output differences over the input bits, with a limit of 2,000,000 equation checks. The result can be `found`, `impossible`, `search-limit`, or `unneeded` for one model. A found input is added to the catalog if needed. The checked policy and fresh validation still determine the usable measurements and their outcome on a new object.

## Plan a distinguishing experiment

When several implementations or rules agree on the inputs you have tried, give TA their predictions on inputs you could try next. You run the chosen experiment against the actual system. Run `node examples/probe-demo.mjs` from the source or unpacked package for a complete plural-rule example using Node's `Intl.PluralRules`.

```sh
ta probe-policy catalog.json
ta probe-policy-fit catalog.json --history LEARN_DIR/history.json
ta probe-policy-check --from-run POLICY_DIR POLICY_SHA
ta probe-plan-from-check CHECK_DIR CHECK_SHA checked-task.json
ta probe-plan catalog.json task.json
ta probe-observe PLAN_DIR PLAN_SHA answer.json
ta probe-audit IDENTIFIED_DIR IDENTIFIED_SHA checks.json references.json
ta probe-catalog-extend AUDIT_DIR AUDIT_SHA new-candidate-id
ta probe-catalog-extend-replay EXTENSION_DIR EXTENSION_SHA
ta probe-learn AUDIT_DIR AUDIT_SHA confirmation.json
ta probe-plan next-catalog.json next-task.json --history LEARN_DIR/history.json
ta probe-replay LEARN_DIR LEARN_SHA
ta probe-policy-replay POLICY_DIR POLICY_SHA
```

All inputs are UTF-8 JSON with `schemaVersion: 1`. Each command returns its archive directory and receipt SHA-256. Use the values returned by the preceding operation in place of the uppercase placeholders.

- **Catalog.** Supply 1–128 unique `candidates` and 1–1,024 unique `probes`. Each probe has an `id`, a positive integer `cost` and one predicted outcome string per candidate, in declaration order. Each probe can cost up to one billion units. The total task budget uses the same unit and can be any nonnegative safe integer, up to 9,007,199,254,740,991. An optional `family` lets cases share history across catalogs with the same family and candidate identities. Set it only when a candidate ID has the same meaning across those tasks. Omitting the family binds history to the exact catalog bytes.
- **Task.** Supply a new `caseId`, a `strategy`, and a total `budget`. Optional `initialObservations` are ordered pairs of `probe` and `outcome`. Their costs count toward the budget, including repeated measurements. To apply a requested observation, submit `{ "schemaVersion": 1, "planSha256": "…", "probe": "…", "outcome": "…" }` to `probe-observe`. The receipt and probe must match the exact step. For another observation use the newly returned receipt. A `checked` task must start through `probe-plan-from-check`; the other strategies use `probe-plan`.
- **Selection.** `first` picks the first affordable split. `balanced` maximizes expected one-step elimination per cost under equal weights. `learned` uses one initial count per identity plus counts from confirmed history. None of these greedy strategies promises a bound on future steps. The plan shows survivors, the chosen probe, possible branches, and cost spent and remaining. A terminal status explains whether one identity survives, several are indistinguishable on this catalog, the answers contradict all candidates, or the budget is exhausted.
- **Worst-case budget.** `probe-policy` finds the minimum worst-case sum of probe costs needed to separate the behaviors in the supplied catalog. Its tree keeps all labels with identical predictions together. Among equally good worst-case choices, it minimizes historical weighted cost subject to the same minimax rule at every subtree. The search visits reachable subsets of up to 128 behaviors. It stops at 16,384 visited states or 2,000,000 branch checks and reports `unproven` if it cannot finish. The task strategy `guaranteed` accounts for any initial observations before searching. It issues a query only when the proven budget fits. A later answer follows the certified branch. `guarantee.source` is `exact-search` for the initial decision and `parent-policy` for a subsequent query. Each separate CLI invocation reconstructs the archive and repeats the root search once during verification. A real target can exhibit behavior missing from every candidate.
- **Fit a complete tree.** `probe-policy-fit` recursively applies the historical one-step elimination-per-cost rule until it reaches behavior-equivalent leaves. It returns a complete executable tree with worst and weighted expected costs without claiming minimax optimality. The archive binds the exact catalog and optional confirmed history. Use the independent checker before treating its costs as an execution budget.
- **Check and execute a proposed tree.** A proven `probe-policy` or fitted archive contains `witness.json`. Give it to `probe-policy-check`, or use `probe-policy-check --from-run POLICY_DIR POLICY_SHA` to bind the check to the exact producer receipt, report, catalog and history. You can also supply a hand-written tree. The file has `schemaVersion: 1`, the exact `catalogSha256`, and a `tree`. Probe nodes declare `kind: "probe"`, `nextProbe`, `cost`, and branches with `outcome` and `node`. Leaves declare `kind: "leaf"` and `candidates`. The checker routes every candidate, charges each probe on its path, checks every outcome branch and ensures that all candidates in a leaf agree on the entire catalog. Its report gives costs per identity, worst cost, and weighted expected cost. A valid tree establishes an achievable upper bound, even if exact search ran out of resources. The checker supports 4,096 nodes and paths of up to 128 observations. `probe-plan-from-check` executes the conditional tree without rerunning exact search, refuses an insufficient remaining budget, and embeds the evidence needed for later offline replay. Run `probe-policy-check-replay DIR SHA` to repeat the check from its own archive.
- **Independent audit.** After an individual identification, freeze a panel with `planSha256` and `checks` in catalog-probe format. Record the real answers separately with `checksSha256` (SHA-256 of the exact panel file), `caseId`, `source` and `observations`. Reusing an existing probe ID requires its original cost and predictions. Observe any subset of the panel. The report counts observed and unknown checks, their actual total cost, mismatches, and the first counterexample. `supported` means all **observed** checks passed. Inspect `complete` to see if the whole panel ran. A refuted or unobserved audit cannot train the next case through its receipt. The archive includes an `extended-catalog.json` with the added checks.
- **Repair a refuted catalog.** `probe-catalog-extend` requires a refuted audit and a new candidate ID. It uses only independent observations for probes already in the original catalog. Every original probe must have an observation; missing values return `incomplete` rather than being extrapolated. Conflicting earlier observations return `inconsistent`, and an already represented behavior returns `already-covered`. A successful extension preserves all former candidate rows, probe IDs and costs and appends one measured outcome column. The expanded catalog is a new hypothesis set, not automatic proof of future benefit: fit or generate a policy, check it independently, and evaluate fresh cases. The extension archive replays offline through `probe-catalog-extend-replay`.
- **Confirmed history.** `probe-learn` accepts a supported audit or an identified plan and a separate confirmation containing `caseId`, `candidate` and `source`. The caller is responsible for the independence and reliability of that source. The receipt binds the exact confirmation bytes. Pass the resulting `history.json` to a later task. To combine independent updates, apply the other confirmation to its own receipt with `--history` pointing at the latest history. Earlier training cases must be present and unchanged. An identical repeat is idempotent, conflicting labels are rejected, and at most 8,192 distinct cases are accepted. Plan, audit and learning archives replay offline with `probe-replay`. Count the cost of acquiring confirmations and running audits when deciding whether the learned method saves work.

Catalogs and histories are capped at 8 MiB each. Valid but inconclusive plans and refuted audits return exit 0 with the outcome in the report. Malformed inputs, stale answers, replay mismatches and rejected learning operations return exit 2.

The method identifier in the receipt selects the replay algorithm. Earlier `probe-policy@1` and guaranteed `probe-plan@1` archives reproduce the original 12-behavior search and work counters. Continuing an existing plan, auditing it and recording its confirmation keep that session's revision. New guaranteed sessions use revision 2; checked sessions use revision 3 and retain their policy-check lineage. Producer-linked checks use `probe-policy-check@2`. Confirmed histories remain usable across these revisions.

### Identify a PCM rounding rule and write a 16-bit delivery

The packaged `examples/pcm-narrow.mjs` adapter models signed 24-bit or 32-bit integer samples narrowed to signed 16-bit. It offers floor, truncation toward zero, and four nearest-rounding rules. All six saturate at the output endpoints. From the package root, generate a catalog and ask TA to choose calibration samples.

```sh
node examples/pcm-narrow.mjs catalog 24 > pcm-catalog.json
printf '%s\n' '{"schemaVersion":1,"caseId":"recorder","strategy":"guaranteed","budget":4}' > pcm-task.json
node dist/cli.js probe-plan pcm-catalog.json pcm-task.json
```

Each requested probe is a `d` followed by the unsigned decimal input word. Feed that word to the converter you want to match, packing it little-endian at the selected width. Return the observed 16-bit word in the same unsigned decimal notation using `probe-observe`. Continue from each returned receipt. A unique candidate identifies a rule within this catalog. Check its output against the target on new samples, including ties, negative values and saturation, before using it for delivery.

With `even` as an example of a verified rule, the command below writes a headerless signed little-endian file. Supply raw PCM samples in their existing channel order. The input must contain a whole number of samples and the output path must be new. For a WAV source, extract the PCM payload first.

```sh
node examples/pcm-narrow.mjs convert 24 even input.s24le output.s16le
```

When calibrating from isolated samples, test whether the same sample has a consistent output inside a longer stream. The following probe repeats a signed 24-bit value exactly at a quantization half step. Run the converter under test on that stream with the same settings as the intended delivery, and save its raw 16-bit little-endian output as `observed.s16le`.

```sh
node examples/pcm-narrow.mjs repeat 24 2176 17 > repeated.s24le
node examples/pcm-narrow.mjs check-repeat 24 repeated.s24le observed.s16le
```

`context-dependent` (exit 1) reports two frame positions with identical input and different observed values. Any per-sample rule using only the input number must fail on at least one of them. `constant-on-probe` (exit 0) records agreement within this stream. Retain independent checks of other inputs and stream lengths. Both commands accept 24 or 32 input bits and 1–65,536 frames. Invalid or unequal geometry, a changing input value or another command error exits 2.

### Calibrate a conversion that depends on packet boundaries

Save several complete observations as JSON. For each packet, record the ordered signed integers the target received and the corresponding signed 16-bit outputs. For example, one observation of a three-frame input can be written as `{"schemaVersion":1,"streams":[{"samples":[128,384,-128],"observed":[0,2,0]}]}`. Keep the boundaries where the target processed the data. The fitter compares full-block and trailing-sample rules at different block sizes and input precisions.

```sh
node examples/pcm-stream.mjs fit 24 training.json > fit.json
node examples/pcm-stream.mjs apply 24 fit.json input.s24le output.s16le 19
```

An `ambiguous` fit can return `nextProbe.samples`. Send that entire sequence to the target as one packet and append its measured answer as a new observation before refitting. An `inconsistent` fit means every model contradicted at least one training sample. Only `identified` reports support delivery. The optional final argument to `apply` gives the number of samples per target packet, including a shorter final packet. Omitting it models the whole input as one packet. The input is headerless signed little-endian 24- or 32-bit PCM and the new output is signed little-endian 16-bit PCM. Check the fit on independent files with the intended packet boundaries before using it for delivery.

For a new target, start with an empty observations array (`{"schemaVersion":1,"streams":[]}`). To reuse earlier experience, supply an optional fourth argument after `fit`, for example `node examples/pcm-stream.mjs fit 24 training.json prior.json`. The prior is `{"schemaVersion":1,"width":24,"models":[{"blockSize":16,"precision":"exact","body":"up","tail":"even"}]}`. Put verified models in most-recent-first order. The fitter prioritizes a probe that would most reduce ambiguity if the first surviving prior were correct, then favors a smaller worst-case group and shorter probes. It keeps the full candidate family until the new converter's actual observations exclude models. The `selection` field records the prior file digest and the preferred compatible model, or a null model when none survives.

### Challenge an identified PCM fit at full scale

```sh
node examples/pcm-challenge.mjs plan 24 fit.json > plan.json
node examples/pcm-challenge.mjs check 24 fit.json observations.json
```

Send each of the eight planned sample arrays to the independent converter as one packet. Record its signed 16-bit outputs in `{"schemaVersion":1,"planSha256":"<digest from plan>","observations":[{"id":"max-1","observed":[32767]}]}`. The digest binds the input width, exact fit file and requested packets. The full plan contains 244 frames and supports 24- and 32-bit inputs.

Read the returned `status` before delivering the file. An observed contradiction gives `refuted` with the first mismatching packet, frame and values, even if some packets are missing. Withhold that fit. Agreement on every observed frame with one or more packets missing gives `incomplete`. Complete agreement gives `agrees-on-challenge` for those eight packets. A valid verdict exits with status 0. Invalid input exits with status 2. The caller applies its delivery policy.

To enforce that decision in an unattended job, use `deliver` with measurements from the intended converter and configuration. Keep the source of the measurements with your job record. The plan digest binds the fit and probe contents. The caller identifies the converter that supplied the answers.

```sh
node examples/pcm-challenge.mjs deliver 24 fit.json observations.json input.s24le new.s16le 19
```

Complete agreement writes a new file and returns `delivery: "written"` with exit 0. A contradiction or incomplete agreement returns `delivery: "withheld"` with exit 1 and leaves the destination untouched. Both reports include the full probe verdict. Malformed evidence, invalid arguments and conversion errors exit 2. The optional final number gives the target packet size in samples, as in `apply`. Withholding applies to every input using that fit and observation set. An accepted file can still contain behavior outside the measured probes. Each output path permits one successful writer.

### Choose when to use calibration history

The packaged `examples/method-selector.mjs` learns a rule from paired reviews of two methods, `inherit` and `reset`. Give each row a unique `id`, the Boolean context available before choosing a method, and both measured outcomes. For PCM, `width32` describes the input, `seenRoute` records a previous verified observation of the converter route, and `sameRoute` says whether the last verified job of this width used that route. Each method outcome contains `qualified`, `calls` and `frames`. A new job only supplies its context.

```sh
node examples/method-selector.mjs fit paired-reviews.json > selector.json
node examples/method-selector.mjs select selector.json new-context.json
```

For example, a context file may contain `{"width32":true,"seenRoute":true,"sameRoute":false}`. A training file wraps rows in `{"schemaVersion":1,"rows":[...]}`. Candidate rules can split on two successive Boolean features. Fitting minimizes failures, then measured calls, then frames across the training rows. A selection records the action and the path through the rule. Use the selected action to start a separate calibration. Include the cost of collecting both reviews when deciding whether to update the selector.

### Choose which reviews to use for the next fit

Use `adapt` when you have a sequence of completed review batches and want TA to choose how much history to retain. A history has `schemaVersion: 1`, the ordered Boolean `features`, and a `batches` array. Each batch has a unique `id` and nonempty `rows`. Each row has the same fields as a paired training row plus `cohortSha256`, a lower-case SHA-256 fingerprint of the underlying task. Use one consistent fingerprint definition across the history. Row IDs and task fingerprints must be distinct throughout. One to 32 batches and up to 8,192 total rows are supported.

```sh
node examples/method-selector.mjs adapt history.json > adaptation.json
node -e 'process.stdout.write(JSON.stringify(require("./adaptation.json").model))' > fitted-selector.json
node examples/method-selector.mjs select fitted-selector.json next-context.json
```

Put batches in the order their paired reviews became available for learning. Verify the chronology and source identities upstream. Keep the next tasks and their answers out of the history. The first batch trains the seed. At each later batch three strategies predict using only preceding batches. `frozen` trains on the seed, `cumulative` on all available reviews, and `recent` on the last completed batch. Their losses accumulate across individual tasks, ordered by failures, calls and frames. Ties prefer frozen, then cumulative, then recent.

Each validation entry records the strategy TA would have chosen **before** reading that batch's outcomes. `adaptiveTotals` scores those actual forward choices. `totals` scores each fixed training strategy across the same batches. `selected` gives the winning strategy for the *next* batch and `model` is its fitted selector. With only the seed, validation is empty and the next strategy is frozen. The input digest covers the supplied history bytes. A new independent batch measures whether adopting the selected model helps. Include the cost of obtaining reviews and fitting the strategies in the adoption decision.

### Request reviews for categorical predictions

`node examples/method-selector.mjs adapt-labels history.json` compares two forecasts of the same categorical outcome. Use the same ordered batches, features and identifiers as `adapt`. Each row supplies `truth` (a category or `null`) and the two observed action outputs. For example:

```json
{"id":"case-1","cohortSha256":"73c4393b493669b3a73f1b32e5c583ff3f07ae0246ad2ddec809e0647d283733","context":{"matched":true},"truth":null,"reset":{"prediction":"shipping","calls":1,"frames":0},"inherit":{"prediction":"support","calls":0,"frames":0}}
```

Use exact, nonblank category strings of at most 256 UTF-8 bytes. Establish which cases are eligible using the same cutoff for both methods. Close the batch only when the costs and predictions for both methods are known. An unreviewed difference returns exit 1 with `status: "needs-review"` and the missing IDs in `reviews.required`. Add their independent labels to the same rows and rerun. Malformed input exits 2.

When all differences have labels, exit 0 returns a model for `select`. For a row where the forecasts agree, every possible truth gives both actions the same correctness. TA can rank their policies exactly while counting each action's own calls and frames. The report includes `failureBounds.min` and `failureBounds.max` for the selected training rows, each held-out batch and the combined validation scores. Unreviewed agreements can hide errors shared by both forecasts. Independently check agreements when absolute accuracy or protected outcomes are adoption criteria. Account separately for running both forecasters to discover agreement, acquiring labels and auditing the result.

### Generate a probe catalog for a quantized network

`ta int8-network-probes network.json request.json` accepts the signed integer network packet used by `int8-network-compile` with `rounding` set to `infer`. Provide a `family` and `probes` containing `id`, `cost` and one signed int8 input vector each. If you have calibrated a layer, pin its rounding mode in the layer declaration. The export accepts per-layer inference and rejects calibration `layerExamples`. It predicts outputs for every permitted profile, without consulting target responses to select a profile. Each candidate label lists the layers in order, using `s` for single rounding and `d` for double rounding. An observed output is the JSON array encoded as a compact string, such as `"[1,-2]"`.

Use the archived `catalog.json` with `probe-plan`. Query the actual backend to supply each requested answer. The export supports at most 64 profiles and 2,097,152 coefficient evaluations. `ta int8-network-probes-replay DIR SHA` reconstructs the exact catalog from the archived packet and input request.

## Exit codes

| Exit | Meaning |
| --- | --- |
| `0` | The requested operation completed. Commands such as `improvement-run` can complete by recording a receipt that includes failed execution arms. |
| `1` | The command returned a negative decision, such as a blocked promotion check, an ineligible evaluation, or a proposal search with no candidate. Strict runs use `1` when a recorded execution arm failed. |
| `2` | TA rejected the invocation, could not complete it, or returned an invalid decision. Invocation and execution errors reported by the CLI itself produce a diagnostic on standard error. Some decision commands also return a JSON decision with exit `2`. |

For other commands that return reports, inspect their command-specific result alongside the exit code. Help and version errors print a diagnostic to standard error.

## Paired evidence benchmarks

`ta benchmark prepare <code-trial-run> [suite]` returns the input paths for each task. In version 2 of the benchmark protocol, `raw` is the original observation and `projected` is the candidate projection of that observation. Submit one answer per input under `answers/<task>/<arm>.json`. Use `ta benchmark score <benchmark-run>` to verify both input identities and score the answers. The observation's provider and digest identify its source.

Previously prepared benchmarks with an unversioned protocol use their original `rea` and `ta` arm names for scoring and replay. Automations should read the returned paths when working across versions. A promotion decision that uses a version 2 benchmark reports the input byte totals as `rawInputBytes` and `projectedInputBytes`. Decisions based entirely on earlier benchmarks retain their original field names.

## Local artifact receipts

`ta artifact-capabilities` lists the installed profiles. `ta artifact-capture <profile> <path>` returns a capture directory and manifest. Read `observation.status` in the directory's `evidence.json` before relying on the result. `observed` means the declared profile completed its observation. `partial` includes a reason and may retain facts read within verified bounds. `unrecognized` means the input lacks the expected framing. All three are recorded results.

- `inspect-elf-dependencies` reads `PT_DYNAMIC` and its file-backed string table. `needed` is in declaration order. Each retained string includes its file byte offset, length including the terminator, and the offset of the corresponding dynamic table entry. This reports the object's direct declarations.
- `inspect-elf-symbols` reads `SHT_SYMTAB`/`SHT_DYNSYM` and `SHT_REL`/`SHT_RELA` on ELF32 and ELF64 in either byte order. Recorded ET_DYN fixtures cover `.dynsym`, `.rela.dyn`, and `.rela.plt`. `functions` contains only named `STT_FUNC` entries and records definition status, binding, value, size, section, symbol entry, and exact name bytes. `exports` applies only to dynamic symbol tables and includes defined global, weak, or unique symbols with default or protected visibility, including functions and objects. Local, hidden, internal, and undefined symbols are excluded. Export rows carry the same value, size, section, symbol-entry, and name-byte evidence. GNU `.gnu.version` and `.gnu.version_d` add `version`, `versionIndex`, `versionHidden`, and `defaultVersion`; a hidden version is not the default selected by name. Version definitions retain their own name-byte ranges. Unknown definitions prevent a default-version claim and produce a partial observation. `.gnu.version_r` adds `versionRequirements`: each Verneed/Vernaux result records the required library, version name/index/flags, associated symbol identities, and exact library/name byte ranges. Function rows for undefined symbols carry the same version and hidden/default fields as exports. Broken Verneed or Vernaux chains produce a partial observation. `references` contains relocation entries with named targets, including `targetType`; a `notype` target is not asserted to be a function. RELA addends are exact signed decimal strings. The shared symbol and relocation inspection limits are 1,024 entries each. Invalid tables produce a partial observation. This profile does not disassemble code, prove that a relocation is a call, or recover a call graph.
- `inspect-elf-unwind-ranges` reads one `.eh_frame` section with 32-bit CIE/FDE records using the reviewed `zR` augmentation and `pcrel|sdata4` encoding. CIEs retain alignment, return register, encoding, instruction-byte count and record location. FDE ranges retain start/end/size, CIE identity and record location. A zero encoded initial location increments `discardedRanges` instead of claiming a relocated runtime address. The CIE and FDE limits are 1,024 each. Other encodings, 64-bit record framing, relocation application, CFA evaluation, `.eh_frame_hdr`, and `.debug_frame` are outside this profile.
- `inspect-pe-imports` reads ordinary imports and RVA-based delay imports. It records DLL names, named entries and ordinals with file offsets. An ordinal is the declared import number. Named entries include their hints. `delayImportsStatus` reports completeness of the delay directory, including partial results for legacy VA-based descriptors.
- `inspect-macho` reads thin Mach-O headers and universal slices, including framed load commands, dylib declarations, RPATH and UUID. Offsets are absolute within the input file.
- `inspect-wasm-interface` reads import and export declarations in a Core v1 module. Import indices count within each external kind. Export indices reference a module index as encoded. Entry ranges cover the complete serialized import or export. Full Wasm validation and component binaries require separate tools.
- `inspect-sqlite-metadata` reads page geometry, stored encoding and schema object identities from a SQLite main file, including table and index root pages. SQL text, table rows and WAL sidecars are outside this profile. An empty header can have no stored encoding. [SQLite file format](https://www.sqlite.org/fileformat.html)
- `inspect-source-map` observes a local standalone V3 map with regular or nested inline sections. Generated and original coordinates are zero-based. Source and name indexes refer to the associated map entry, and section offsets compose into absolute generated coordinates. Embedded source is recorded as a presence flag. The profile reads only the selected file. [ECMA-426](https://426.ecma-international.org/)
- `inspect-java-class` reads the local JVM class version, internal class and parent names, implemented interfaces, and declared field and method descriptors, flags and byte ranges. It reads attribute framing within fixed budgets. This observation exposes declared file structure. [Java Virtual Machine Specification, class file format](https://docs.oracle.com/en/java/javase/27/docs/specs/jvms/jvms-4.html)

`ta artifact-replay <capture-directory>` verifies the sealed manifest and observation using the saved files. For a version 1 capture, run `artifact-capture` again on input matching the recorded artifact digest to regenerate the observation.

### Answer questions about a native function

Use a local linked, little-endian, 64-bit ELF or thin Mach-O image with x86-64 or arm64 instructions. The host supplies LLVM objdump (`xcrun llvm-objdump` on macOS or `llvm-objdump` on PATH). TA feeds it the captured bytes, checks returned instructions against their original file ranges and records the decoder version. Function starts come from ELF symbols, supported unwind records or Mach-O function-start metadata. Bytes without a supported boundary remain unattributed. The decoder has a 15-second timeout and an 8 MiB output limit per invocation. The inventory accepts up to 50,000 instructions and 8,192 regions. Check the report's status and limitations.

```sh
ta artifact-capture inspect-native-code ./library
ta native-call-graph CAPTURE_DIR 0x1040 callers 3 100
ta native-integer-behavior CAPTURE_DIR 0x1040
ta native-xrefs CAPTURE_DIR to va:0x1040
ta artifact-capture inspect-native-languages ./library
ta native-xrefs LANGUAGE_CAPTURE_DIR from file:512
```

Substitute an entry address or file offset from the saved `evidence.json`. Graph, reference and behavior queries verify the archived evidence and return its ID. They can run after the original file is removed. To independently regenerate the capture, use the same artifact and record the decoder version.

- **Calls.** `callers` and `callees` walk breadth-first to depth 0–32. The optional site budget is 0–50,000 (default 50,000). Each site retains its original direction and location, even when several sites call the same function. The report identifies a depth cut or the first site beyond budget. Indirect sites with unknown targets remain visible going forward. The reverse view reports how many unknown-target sites occur in the capture. Self-recursion and mutual recursion are recorded over resolved direct edges.
- **Behavior.** The integer projection reconstructs the low 32-bit return value at a terminal ARM64 return for up to 128 contiguous instructions. It checks each instruction word against its textual decoding. Supported operations include selected move, add, subtract, bitwise operations, immediate 32-bit rotation, 32-bit byte reversal, unsigned comparisons and conditional selections over known register values. Successful output is a C function body using `<stdint.h>` and incoming unsigned 32-bit arguments named `w0` through `w7`. Missing register or flag definitions, control-flow branches, memory access and unsupported encodings return `partial` with a reason. The projection describes the observed register contract. An original source signature, general side effects and arbitrary function bodies require additional evidence.
- **Cross-references.** Omit the direction and coordinate to list recorded relations. Use `from` or `to` with a virtual address (`va:0x1040`), a decimal file offset (`file:512`) or an ELF symbol-table identity (`symbol:2:3`). Code captures expose direct call operands, selected branches and PC-relative data or address computations. A page reference identifies a page; a `conditional` row with `via` assumes execution through the cited producer. A nonadjacent register-derived row also cites each accepted intervening instruction in `through`. TA tracks at most eight intervening instructions within a function and stops at unknown effects, clobbers, discontinuities, and recognized control-flow boundaries. Language captures relate metadata records to declaration strings, descriptors or implementation offsets. For a direct local Objective-C superclass, an `objc-superclass` row connects the child class descriptor to the parent descriptor and cites the superclass pointer field at `evidence.pointerByteOffset`. Use the child's descriptor with `from` or the parent's with `to`. Roots, unresolved external parents, cyclic relations and older captures without pointer evidence yield no superclass edge. An ELF symbols capture relates a relocation **record** to a symbol identity and retains its encoded offset, addend and type. An empty query says only that this capture has no matching recorded relation.
- **Language structures.** The language profile requires thin little-endian 64-bit Mach-O. It reads linked Swift nominal types, stored property names and enum cases from supported reflection records. Objective-C method symbols attest owner, category and selector where retained. Supported linked runtime records can also recover classes, local superclasses, instance and class methods, type encodings and implementation locations after local symbols are stripped. Swift protocol declarations appear in `swiftProtocols`. Direct links between two identified local descriptors appear in `swiftConformances`. Use `native-xrefs` from the type's descriptor file offset or to the protocol's descriptor file offset. Each `swift-conformance` row cites the two pointer locations. A nonzero `conditionalRequirementCount` records the number of requirements whose truth is still unknown. For an indirect protocol reference, TA accepts a supported 64-bit chained rebase in a local `__DATA_CONST,__const` or `__DATA_CONST,__got` slot when it resolves to an inventoried protocol descriptor. The reference evidence includes the slot position. External binds, unrecognized pointer encodings and dynamic dispatch require additional evidence.

### Model headers

`ta artifact-capture inspect-model-artifact <path>` reads the selected local safetensors file, GGUF v2 little-endian file, or GGUF v3 file in either byte order. It reads at most 16 MiB of header bytes. The complete result records metadata and tensor names, types, shapes, header declaration byte ranges, absolute data offsets, and storage sizes for supported types. GGUF large values may be summarized, and integers outside the exact JSON number range may be represented as decimal strings. Format and inventory limits can produce a partial report.

`headerCoverage` describes how far parsing got. With complete declarations, `storageStatus` checks the declared layout and tensor extents against the measured file size. GGUF alignment padding and tensor contents are outside this check. A truncated payload can leave a complete header and a partial observation. [GGUF specification](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md) · [Safetensors format](https://github.com/safetensors/safetensors#format)

Model captures use schema version 2. In `capture.artifact`, `bytes` is the measured total file size, `headerBytes` is the length of `header.bin`, and `headerSha256` identifies exactly those saved prefix bytes. A valid safetensors prefix contains the eight-byte length and the declared JSON header. A valid GGUF prefix ends after the last declaration. Evidence identity includes the file size. Equal headers and sizes can produce equal evidence even if the payloads differ. `artifact-replay` verifies the prefix digest, parses the saved bytes again using the recorded file size, and compares the resulting observation. Old captures preserve their version 1 digest contract. The coding evidence lifecycle's `improvement-run-evidence` requires a version 1 full-artifact identity.

### Linux module declarations

`ta artifact-capture inspect-linux-module /path/to/driver.ko.zst` reads a relocatable ELF's `.modinfo` section. A complete observation has `format: "linux-module"`, the ELF class, endianness and machine, a `section` with index, byte offset and size, and ordered `entries`. Each entry contains `key`, `value`, `byteOffset` and `sizeBytes`. Its range in the **expanded ELF image** includes the terminating NUL. Repeated keys and empty values retain their original positions. These are build declarations. Loader compatibility, module signatures and the running kernel require separate verification. An intermediate object can contain the same declarations. [Linux external modules](https://docs.kernel.org/kbuild/modules.html)

Input bytes determine the encoding. Raw ELF, gzip and Zstandard use Node.js. XZ uses the installed `xz` executable. Missing XZ support, invalid compressed data or a decoding limit yields `partial` with a reason and null image identity. Capture limits the source and expanded image to 48 MiB each. Section discovery examines up to 65,536 section headers. Inside the section, TA reads up to 4 MiB, 16,384 nonempty records and 16 KiB per record. It reports unavailable or ambiguous evidence as partial. [XZ command options](https://tukaani.org/xz/man/xz.1.html) · [Zstandard frames](https://www.rfc-editor.org/rfc/rfc8878.html#section-3.1)

`capture.artifact.sha256` identifies the file you supplied. `observation.moduleImage` gives its compression (`none`, `gzip`, `xz`, or `zstd`), expanded byte count and expanded SHA-256. In coding qualification and forward-learning campaigns, multiple encodings of the same identified image count as one source. This check requires the full capture input used by `improvement-run-evidence`. Version 1 archive replay checks the recorded observation and file identity after the input has been moved or removed. Keeping the original file allows the cited ELF bytes to be checked again.

## MCP over standard input and output

Configure an MCP client to launch the installed `ta` executable with `["--workspace", "/path/to/artifact-workspace", "mcp"]`. Use a directory containing the artifacts you intend the client to read. The server uses one UTF-8 JSON-RPC message per line. It supports per-request MCP 2026-07-28 and the 2025-11-25 or 2025-06-18 initialization handshake. [Current stdio binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio) · [Initialization-based revision](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)

| Tool | Arguments and result |
| --- | --- |
| `artifact_capabilities` | Takes an empty object and returns the same artifact catalog as the CLI. |
| `artifact_capture` | Takes `capability` and a workspace-relative `path`. It seals the result under `runs/` and returns `captureId` and the capture manifest. Add `inlineEvidenceLimit` (1–16384 UTF-8 bytes) to request the complete evidence with that reply. Profiles requiring prior enrollment use the same enrollment rules as the CLI. |
| `artifact_evidence` | Takes `captureId`, optional `offset` in bytes, and optional `maxBytes` in the range 4–16384. Each page verifies the archive and includes its evidence digest. Concatenate pages by following `nextOffset` from zero to null. |

When requested, `inlineEvidence` contains `text` (the exact JSON written to `evidence.json`), `sizeBytes`, and `evidenceSha256`. If the evidence exceeds the limit, this field is `null`. Use the returned `captureId` to read it in pages. The inline reply uses the bytes sealed by this call. An independent read or replay checks the archived bytes again.

The server accepts one in-flight tool call and incoming messages up to 64 KiB. When the server receives cancellation before the capture is sealed, it discards tentative files and suppresses the reply. A canceled request can leave a valid capture if it has already sealed. Paths must be workspace-relative and symlink components are rejected on lookup. Configure the workspace for trusted local writers and use operating system isolation for a separate filesystem permission boundary.

## Observed web behavior

The [study example](../fixtures/web-rebuild/study.json) records the document title, a shared initial view, and zero or more reset-based traces. Each view contains a visible heading, status text and an ordered list of uniquely labeled buttons with enabled flags. Titles, headings and button labels collapse whitespace before comparing them. Each trace records button labels and the next view.

The builder starts with one context per visible view. Conflicts on an observed transition refine the relevant views by a suffix of up to four preceding events. An event records a visible view and the action taken from it. If this bound fails to distinguish observed successors, the build rejects the evidence. Refined receipts record the history used and the number of affected views. A build with no refinements keeps the original version and receipt format.

`ta rebuild-web <study.json> [parent-build-directory]` generates a standalone `index.html` and a record of its input, output and optional parent digests. A revision verifies its parent and requires a matching title and initial view and new trace IDs. The builder uses at most 128 traces, 4096 steps and 512 visible states. Unknown actions in a partial build show a notice and leave the view in place. A ready build covers every enabled action in its observed views.

`ta rebuild-web-check <build-directory> <expected.json>` checks a separate packet with the same schema. Cases report matching, unobserved or mismatched paths and flag identical study action sequences. Exit 1 reports an unobserved or mismatched case. The checker compares the modeled views. Visual rendering, keyboard interaction and behaviors outside the study require separate browser checks. `ta rebuild-web-replay <build-directory>` regenerates the HTML from archived observations and verifies byte identity. The copied HTML opens without its source workspace. [CSP element hashes](https://www.w3.org/TR/CSP3/#match-element-to-source-list)

## Logic trials

`ta logic-trial <logic.json>` reads the [version 1 logic packet](../fixtures/logic/full-adder.json). Expressions use booleans, input names and arrays with `not`, `and`, `or` or `xor`. Each output has a baseline expression and a string of expected truth bits. Read the bits in assignment order starting at zero, with the first named input representing the least significant index bit. A run supports up to 12 Boolean inputs and 32 outputs.

The generator compares a fixed tree rewrite and a bounded Shannon decomposition of the baseline behavior. It searches without the expected truth bits, choosing a decomposition only when it preserves the baseline and reduces operators with no depth increase over the fixed rewrite. Qualification compares baseline and selected candidate against every truth bit. Exit 1 reports a failed truth table, a cost regression or no reduction in operator count. Operator count and depth describe the expression tree. Repeating the command on the same packet and engine version reproduces its receipt.

`ta logic-export-rtl <logic.json>` saves a passed logic trial as a single combinational `candidate.sv` module with stable numbered input and output ports. The manifest maps these ports to the input packet names. It binds the logic report and HDL digests. `ta logic-rtl-replay <build-directory>` requalifies the archived packet and checks that the exact module is reproduced. Use the recorded generator version for replay. External simulation, clocked RTL, and physical synthesis and timing are separate checks. [Icarus Verilog simulator flags](https://steveicarus.github.io/iverilog/usage/command_line_flags.html)

## Clocked state machines

`ta rtl-state-trial <machine.json>` accepts the [version 1 sequence detector packet](../fixtures/logic/sequence-detector.json), with up to 256 named states. Each state declares exactly two transitions, ordered by input 0 and 1. Each transition names a successor and output bit. On a rising clock edge with reset asserted, the machine enters the declared reset state and sets the registered output to 0. Operation starts with a reset edge. The trial counts declared and reachable states and register width. State names are input identities.

The reducer merges indistinguishable reachable states and removes unreachable states. Qualification traverses every reachable baseline-candidate pair from reset and checks both data transitions and reset from each pair. A ready trial records its input, class mapping, checked transition counts and both SystemVerilog files. A machine with no state reduction returns exit 1. `ta rtl-state-replay <build-directory>` regenerates both archived files and checks the manifest and file bytes. Timing, area, power, and behavior for non-binary HDL values need separate tests.

## Reasoning campaigns

`ta reasoning-campaign <protocol.json>` accepts the [version 1 sample](../fixtures/reasoning/campaign.json). Supply 3–8 rounds. Both development and holdout contain up to 24 cases and must include both families. Each case has `id`, `family`, and `input`. The campaign rejects repeated IDs and normalized problem inputs across phases. Formula normalization handles literal and clause ordering, duplication, and tautologies. Graph normalization handles edge ordering, duplicate parallel edges and nonnegative self-loops. Relabeled isomorphic problems still require separate cohort review.

- `cnf-sat` takes `variables` from 0–14 and up to 128 clauses. Literal indices are signed and start at 1. SAT answers contain an assignment, which is checked directly. UNSAT answers are verified by exhaustive enumeration.
- `weighted-path` takes `vertices` from 1–64, `source`, `target`, and up to 512 directed `[from,to,weight]` edges. Vertex indices start at 0. Nonnegative integer edge weights are capped so path arithmetic remains exact. The answer includes a route and length or an unreachable verdict. Independent Bellman–Ford verifies distances and the verifier checks the route.

`policyAttempts` bounds development sweeps per family per round at 1–3. `workBudget` is a cap of 1–1,000,000 charged steps per solve. The fixed arm uses weighted DPLL and heap Dijkstra. The reset arm selects from the same initial order each round. The inherited arm keeps prior development wins and tries an untested policy when the attempt budget has room. Each arm selects the lowest-work policy whose development answers all verify. Holdout answers never update its policy history.

Work counters are comparable across arms within a family. They cover its charged search operations and include rejected and exhausted attempts. They exclude the independent verifier and common campaign overhead. Any speed claim needs separate measurement of wall-clock time. The summary reports work on development, holdout and both combined. It records concrete case IDs for missed verified answers and the largest work gains and losses against each control. It flags when selection work erases a holdout saving.

Exit 0 requires full verified holdout coverage in every arm and combined savings against both controls. No family can use more combined or holdout work than either control. Exit 1 records `not-demonstrated` with the same archive format. Exit 2 indicates invalid input or a replay mismatch. `reasoning-campaign-replay <run-directory>` recomputes the entire report from the archived protocol and checks the saved report bytes.

### Structural cohorts and exploration cost

To use version 2, set `schemaVersion` to `2` and add `adoptionHorizon`, an integer from 1–10,000. It declares the expected number of future solves per cohort. Declare it before holdout evaluation. All three arms use the same per-solve budget and pay classification work. The fixed control uses forward chaining for Horn CNF and BFS for uniform nonnegative edge weights. It uses the version 1 fixed algorithm in the general cohort. Reset and inherited arms may also evaluate the other two policy choices.

The attempt cap in version 2 applies per structural cohort in a round. Each present development cohort starts with the structural fixed policy. The reset arm starts with an empty history. The inherited arm can probe untested challengers, then skips observed challengers whose development evidence cannot justify another probe at the declared horizon. If the fixed policy fails development, the bounded search can try challengers again to recover coverage.

When the fixed policy and a challenger both verify, adopting the challenger requires projected savings to exceed the full development cost of that round's challenger attempts. The decision reports the work spent, observed development savings, break-even number of future solves and skipped policies. Holdout cases from cohorts absent in development use the fixed policy and contribute no selection evidence. Final qualification uses actual development and holdout work and the same outcome rule as version 1.

### Does learning after the first round help?

Use `schemaVersion: 3` with the version 2 fields to compare continuous updating with first-round training. Both `inherited` and `frozen` start without history, pay for the same first-round development trials and use the same selection algorithm. The report names the warmup round in `frozenAfterRound`. Later the frozen arm starts each round from that same snapshot. It can test a challenger on the current development cases, including a previously unseen cohort, but those results do not carry into its next round. Only the inherited arm updates its history across later rounds. Holdout answers never train either arm.

Each family's totals charge all four arms for development and holdout from the first round. Exit 0 requires verified answers on every registered holdout for every arm. Within each family, inherited holdout work and total work must each be at most the corresponding work in every control. In addition, inherited total work must be strictly smaller in at least one family for **each** control, including frozen. A tie with frozen returns `not-demonstrated`. Exit 1 preserves that comparison for replay. Replaying a version 1 or 2 archive uses its original three-arm rule.

## Verify and measure an int8 linear operator

```sh
ta int8-linear-trial fixtures/int8-linear/two-channels.json
ta int8-linear-trial fixtures/int8-linear/two-channels.json --optimize-for macs
ta int8-linear-replay TRIAL_DIRECTORY RECEIPT_SHA256
ta int8-linear-measure TRIAL_DIRECTORY RECEIPT_SHA256 /usr/bin/cc
ta int8-linear-measure-audit MEASUREMENT_DIRECTORY MEASUREMENT_SHA256 TRIAL_DIRECTORY
```

A version 1 packet supplies a row-major signed int8 weight matrix, one signed int32 bias per output row, input vectors and the expected int32 output vectors. Each output is the row's dot product plus its bias. Dimensions are 1–1,024 input features, 1–256 output features, up to 65,536 weights and 1–256 sample vectors. The trial accepts at most 2,097,152 dense multiply-accumulates across all samples and a 4 MiB JSON file. It rejects a row when any legal int8 input could overflow the int32 accumulator, including an intermediate sum.

The trial compares dense and compressed sparse row (CSR) evaluations with an arbitrary-precision column-wise reference and the supplied answers. Exit 0 records a passing trial. Exit 1 records the first incorrect output and leaves `report.selection.kernel` null. Invalid input exits 2. The static objective defaults to `storage`, the emitted arrays' combined bytes. `macs` counts scalar products accumulated per vector. Ties select dense. Sparse storage includes the signed weights, 16-bit column indices, 32-bit row offsets and int32 biases. An empty CSR matrix still allocates a one-element values array and a one-element indices array for C11 portability.

The archive contains the original packet, report, receipt and two standalone source files, `dense.c` and `sparse.c`. Each implements `void ta_linear(const int8_t *input, int32_t *output)`. Provide distinct input and output buffers of the declared lengths. Replay checks the supplied receipt digest, regenerates the report and both sources, and compares their exact bytes.

For native verification on Linux or macOS, pass the absolute path of a trusted C11 compiler that accepts `-O3 -fno-lto` to `int8-linear-measure`. TA regenerates both sources from the verified packet, compiles them separately and checks every output against an integer reference. A wrong output produces a counterexample and exits 1 before timing. The receipt binds the report and timing harness to the source trial.

The `int8-linear-measure@2` method first runs paired probes, increasing the repeat count equally for both kernels until both take at least 100 microseconds. It stops early when the next increase would put the slower kernel above an estimated 2 milliseconds or the batch reaches its work limit. One batch permits at most 131,072 repetitions, 262,144 vector calls and 16,777,216 dense multiply-accumulates. The report records the raw probes, the stop reason and the work spent on calibration, warmup and measurement.

TA then warms up both kernels twice and times eight fresh pairs at the chosen batch size, alternating which kernel runs first. To select a kernel, its median batch time must be at least 20 microseconds, its median must be at least 10% lower than the other's, and it must take at least 5% less time in seven of eight pairs. Otherwise `selection.kernel` is null. The report includes raw batch times, compiler identity and flags, host details, object sizes, and separate compile and link times.

Given a trusted measurement digest, `int8-linear-measure-audit` reads the measurement and source trial offline. It checks the source trial, C harness, work counts and the choice derived from the recorded samples. It accepts both the earlier fixed-size method and the calibrated method. Exit 0 means the evidence is internally consistent. Read `measuredStatus` to distinguish a measured result from a verified failure. Inconsistent inputs exit 2. Timings come from the original host and compiled binaries are represented by digests. A party that supplies the archive and a new digest could fabricate mutually consistent observations. Use a digest from a trusted source and repeat native measurement on the target host for independent performance evidence.

### Generate kernels from shared weights

In `fixtures/int8-linear/shared-weights.json`, two outputs each need `2*x[0] - 3*x[1]`. TA can emit a C function that computes that expression once and uses it in both outputs. The straight-line comparison computes each row separately. Both functions use the same C11 interface as the existing dense and sparse kernels.

```sh
ta int8-linear-trial fixtures/int8-linear/shared-weights.json
ta int8-linear-synthesize TRIAL_DIRECTORY TRIAL_RECEIPT_SHA256
ta int8-linear-synthesis-replay SYNTHESIS_DIRECTORY SYNTHESIS_RECEIPT_SHA256 TRIAL_DIRECTORY
cd SYNTHESIS_DIRECTORY
cc -std=c11 -O2 direct.c verify.c -o check-direct && ./check-direct
cc -std=c11 -O2 factored.c verify.c -o check-factored && ./check-factored
```

Use the directories and digests printed by the first two commands. Synthesis reads a verified trial. A passing trial produces `direct.c`, `factored.c`, `verify.c`, a report and a receipt. A failed trial returns its first counterexample and exits 1 without writing a synthesis archive. Invalid input exits 2. New trials and synthesis require exact integer values even when written as JSON decimals or exponents. Historical trial replay retains the original numeric interpretation. The two archives can move independently. Offline replay regenerates every output and checks its bytes against the original receipt.

The generator uses only the weights and biases. It scans adjacent nonzero terms in each row and matches both column positions and signed weights across rows. It tries the most frequent pairs first, breaking ties by first occurrence. Each chosen pair must still have at least two non-overlapping uses. If it finds none, the two sources are identical. `report.plan` gives the number of source-level multiplications and additions per call (including multiplications by one), together with the counts of shared definitions, uses and reuses. Compilers can eliminate or combine these operations. Measure compiled kernels on the target CPU and include build cost when deciding whether to adopt one.

Link either kernel with `verify.c` to check it on a host with a C11 compiler. The driver tests the supplied examples, the all-zero input, one unit vector per input column and two alternating int8 endpoint vectors. The zero case checks the bias and the unit vectors isolate each coefficient of the generated affine map. The driver computes its expectations from the original packet, separately from the pair search. It prints a JSON pass count or exits 1 with the first vector family, vector index, output index, expected value and actual value. The synthesis receipt binds the driver source. A successful compiler run is a separate observation on that host.

### Compile a network for a measured rounding convention

A quantized layer passes an int8 activation to the next layer. Even when two kernels have identical int32 accumulators, their final outputs can disagree if they round that activation differently. The following example has two layers. Each scales its accumulator by one quarter. A measured input of 1 produces 0 in the first layer and 1 in the second.

```sh
ta int8-network-compile fixtures/int8-linear/rounding-network.json
ta int8-network-replay NETWORK_DIRECTORY RECEIPT_SHA256
cd NETWORK_DIRECTORY
cc -std=c11 -O2 network.c verify.c -o check-network && ./check-network
```

A version 1 JSON packet specifies `layout` (`dense`, `direct` or `factored`), `rounding` (`single-rounding`, `double-rounding` or `infer`), `layers`, `inputs` and independently obtained final `expected` vectors. Per layer, supply row-major signed int8 `weights`, original signed int32 `bias`, signed int8 `inputZeroPoint` and `outputZeroPoint`, and signed int8 activation bounds `activationMin` and `activationMax`. Each row has one positive signed int32 Q31 `multipliers` entry and one `rightShifts` entry from 0 to 31. The exact scale is `multiplier / 2^(31 + rightShift)`. Weights use zero point zero. A layer can override the network's rounding name explicitly. Its input width and zero point must match the preceding output.

With single rounding, the full integer product is rounded once, with an exact halfway value going to the larger integer. With double rounding, the Q31 high product is rounded first using the same tie rule, then the remaining right shift rounds to nearest with ties away from zero. Both paths add the output zero point and clamp to the layer bounds. The compiler uses exact integer arithmetic for this distinction.

Use `infer` when the backend's behavior needs measurement. By default, each unpinned layer may use either mode. TA tests all combinations when they fit the limit of 64 configurations and 2,097,152 coefficient evaluations across all configurations and supplied examples. Above either limit, it asks for layer observations. If multiple configurations pass, TA can return a witness input with two different predicted outputs and the associated choices. Query the target for that input, add its answer to the packet, and run again. A one-dimensional input has just 256 possible codes. If all surviving configurations agree across that entire domain within the probe budget, the receipt records their equivalence. It also records how many configurations it tested and how many matched. Multidimensional probes use constant vectors followed by individual column endpoints and never establish global equivalence. The probe budget is 2,097,152 coefficient evaluations across the surviving configurations.

For a backend that uses different conventions at different layers, an inferred packet can include `layerExamples`, one entry per layer. Use `null` for an unobserved layer. Each entry has paired actual input and output activations on that layer’s quantized int8 interface. TA retains each compatible convention, respects explicit layer overrides and checks the assembled network against the supplied final outputs. Use the optional `inferenceScope: "uniform-default"` only to test the narrower hypothesis that every unpinned layer shares a single convention. The receipt identifies any mixed configurations outside that comparison. The default scope is `"per-layer"`. A layer observation records which conventions fit, even if the operator has pinned a particular mode. Learned layer choices appear in `report.network.layers[].rounding`. The receipt also includes each attempted default, its actual layer modes and the first mismatch in the examples. Requested rounding, chosen fallback and per-layer results are separate fields.

The packet supports up to 32 fully connected layers, 1,024 input columns and 256 output rows per layer, 65,536 weights across the network and at most 256 example vectors. The whole-network examples and the additional per-layer observations each have a limit of 2,097,152 coefficient evaluations per mode. The compiler checks that zero-point folding and every partial sum fit int32 for every admissible input. The input file limit is 8 MiB. Use unpacked integer tensors from a trusted model reader.

A passing result archives `network.c`, `verify.c`, the packet and receipt. The exported entry is `void ta_network(const int8_t *input, int8_t *output)`. A failed or ambiguous comparison archives the evidence alone and exits 1. Invalid input exits 2. Replay checks the full packet, decision and emitted sources without a compiler or the original input file. The report records JavaScript verification on supplied vectors. Compile and run the standalone verifier to check the C implementation on the target machine.

## Run receipts and strict automation

```sh
ta --workspace ./workspace improvement-run --strict routing input.json
ta --workspace ./workspace improvement-run --strict routing input.json TRIAL_ID
```

`--strict` is an option for `improvement-run` and goes immediately after the command. It changes the exit status after TA records the receipt. With one execution arm, exit `0` means the baseline returned. With an optional trial, exit `0` means both arms returned. Exit `1` produces the same receipt format and means at least one requested arm failed. A returned arm can still require human review or feedback before qualification.

The existing `improvement-run <object> <input.json> [trial-id]` form exits `0` when it records a receipt even if one arm reports failure. Both forms write one JSON object to standard output for a recorded result. The receipt fields for integrations are listed below.

- `objectId`, `id`, and `releaseId` identify the object, its run receipt, and the active release.
- `trialId` is `null` for a baseline-only run and identifies the trial for a shadow run.
- `baseline` is present in each receipt. `candidate` is present for a shadow run.
- Each arm has a `status` of `returned` or `failed`. A returned arm has an `output` JSON value. A failed arm has an `error` string for diagnosis.

Use `id` with `ta improvement-replay <object> <run-id>` to replay the recorded case. Match exit conditions and arm `status` values in scripts. Parse JSON without depending on field order, optional metadata, or diagnostic wording.

### Check an independent reference during feedback

When a `data-quality` reviewer supplies `expected`, each arm's `accepted` must match whether the recorded execution returned that exact JSON value. Object key order is immaterial, array order matters, and a failed execution cannot match. Keep `protectedPass` as a separate verdict. To require this rule and a reference for every review in any domain, set `gate.feedbackBasis` to `"exact-output"` when initializing the object. A reference may be JSON null. Existing workflows that use external acceptance decisions can continue reporting those decisions without selecting an exact-output gate.

Use `improvement-correct OBJECT RUN_ID correction.json` to replace a reference. When the original reference has become unreliable and there is no replacement, submit `{"source":"reviewer","withdrawExpected":true}`. You may add a note. TA keeps the original observation, records the withdrawal, and removes the review's eligibility for candidate search and qualification. To supply evidence for that run again, submit a correction with a reference and consistent arm verdicts.

After upgrading an older ledger, `improvement-status` lists contradictory effective reviews in `feedbackConflicts` and the releases they block in `blockedByFeedback`. The stored release ID may still describe a historical approval. Correcting the evidence withdraws the affected approval using the ordinary governance mechanism. `withdrawnFeedbackRuns` identifies explicitly retracted reviews. Only fields relevant to the object's state need be present.

### Generated coding candidates

`ta improvement-propose <object> --budget <count>` uses the active coding release and its corrected development feedback. The built-in JavaScript import projector retains its existing generation method. For an owned standalone module with annotated operators, a block comment `/* ta:edit */` directly before a supported operator authorizes a local candidate edit. For example, `weight /* ta:edit */ < limit` can produce a candidate using `<=`. Supported operators are `<`, `<=`, `>`, `>=`, `===`, `!==`, `&&`, `||`, `+`, `-`, `*`, `/` and `%`. The generator accepts at most sixteen marked sites and tries one operator change per candidate. It checks syntax and the source size before counting a candidate against the 1–10 attempt budget.

A corrected returned output must differ from the recorded output before operator generation runs. Development cases score the proposed edits. The recorded trial and promotion evaluate the applicable frozen cases, protections and matched feedback. The generation method is reported as `corrected-annotated-operators-v1`.

If neither the import projector nor the annotated operator generator produces a candidate, a correction to an array in the returned JSON can trigger `corrected-collection-windows-v1`. The editor recognizes ordinary JavaScript calls of the form `.slice(0, N)` and `.slice(-N)` with a positive safe integer literal. It tries removing the limit, taking one more item, or taking one fewer item, in that order. Each candidate retains the call and changes one site. The editor probes at most 32 call sites and considers up to 16 eligible ones. A correction can identify a missing item without identifying which call caused it. Include intentionally limited outputs in the protected cases when a larger result would be wrong.

To use earlier searches from the same Git workspace, run `ta improvement-propose TARGET --budget 1 --learn-from SOURCE [SOURCE ...]`. Supply up to 32 distinct coding objects. Use `SOURCE@COMMIT` to reproduce the ledger as it stood at a full Git commit ID. A bare object name reads its current snapshot, including label corrections and withdrawals. Each attempted edit contributes a success when it passed every distinct corrected development case. Classes are ranked by `(successes + 1) / (attempts + 2)`, with the default order breaking ties. Count the work spent on source searches separately when comparing methods at a given target budget.

The receipt stores the attempted edit kinds, number of distinct corrected cases and digest of the input/expected pairs in `search.collection` for a trial or `collection` for an unsuccessful search. When learning is requested it also records source snapshots, class counts and the number of excluded searches. Duplicate observations of the same edit and corrected material count once, including compressed copies of the same kernel module. Training excludes searches with withdrawn parents, invalidated or changed development evidence, and development inputs that overlap the target's suite or corrected feedback. Independent qualification and activation follow the ordinary trial rules.

#### Infer an array window from corrected output

Run `ta improvement-propose OBJECT --budget 1 --use-feedback` when a trusted JavaScript report returns the wrong rows. For example, a review might ask that the preview still contains one row but the report includes rows two through four. TA examines ordinary `.slice(...)` calls with one or two literal integer bounds. It temporarily opens one window, locates the desired contiguous sequence in the returned array, and tries a change at that site. A proposed module must reproduce the entire expected JSON for every supplied development correction. An order change or a missing row upstream of the window may leave no candidate. Trial, protected-case, and promotion checks run through the usual lifecycle.

The method is recorded as `feedback-guided-windows-v1`. `search.feedbackWindow.planning` records eligible sites, reviewed examples, development executions (`probes`), failed executions (`failedProbes`, included in probes), and emitted candidates (`proposed`). On a search without a candidate, the same metadata is at `feedbackWindow.planning`. Allow up to 32 syntax checks, eight eligible sites, 4,096 elements per inspected array, and 64 development executions per search. The ordinary 1–10 candidate budget controls subsequent scored attempts. Count both the planning executions and the scored attempts when comparing cost.

Append `--learn-from SOURCE[@COMMIT] ...` to rank plausible edits with earlier `corrected-collection-windows-v1` searches. Sources, pinned ledger commits, attempt counts, and the resulting ranking appear in `feedbackWindow.training`. More or fewer items here can involve a change of several positions. Ties use the guided editor's usual preference for a finite change before dropping a limit. A history-guided candidate must still pass every development correction. Comparing the two modes on new tasks tests whether changing the search order helped.

### Choose an input for review

Use `ta improvement-query OBJECT manifest.json` when several versions fit the available evidence and another label costs time. Include the candidate artifacts and a pool of fresh inputs. TA adds the active release as `parent`. The pool contains no answers. A data-quality manifest can look like this.

```json
{
  "schemaVersion": 1,
  "candidates": [{"id":"require-region","artifact":{"schemaVersion":1,"checks":[{"id":"region","field":"region","kind":"required"}]}}],
  "pool": [{"id":"missing-account","input":{"region":"north"},"cost":1},{"id":"complete","input":{"region":"west","account":4},"cost":4}],
  "maxExecutions": 12
}
```

TA evaluates mature, explicitly labeled development runs, including accepted outputs. It rejects pool inputs that overlap each other, historical runs or fixed evaluation cohorts. For each eligible input, it groups the remaining candidates by the complete output they predict. Its score is the fewest candidates that any predicted answer would eliminate divided by the declared review cost. Cost is a caller-supplied relative unit from 1 to 1,000. Supply 1–15 candidates in addition to the active release, 1–64 inputs, and an execution cap of 1–512 covering both known and fresh inputs. A failed or incomplete pool evaluation cannot supply a vote.

`report.selection` gives the status, remaining candidate IDs, chosen input and execution counts. A selected input has a complete partition of predictions. Inspect `coverage` to distinguish an exhaustive search, a proven optimal single question and a partial search. When the known labels already settle the choice, the archive has no selected sample. The report makes no estimate of the cost of future rounds.

```sh
ta improvement-query-replay OBJECT QUERY_DIRECTORY RECEIPT_SHA256
ta improvement-query-review OBJECT QUERY_DIRECTORY RECEIPT_SHA256 label.json
ta improvement-run-once OBJECT REQUEST_ID QUERY_DIRECTORY/sample.json
ta improvement-feedback OBJECT RUN_ID outcome.json
ta improvement-query-propose OBJECT QUERY_DIRECTORY RECEIPT_SHA256 RUN_ID
```

The label has the form `{"schemaVersion":1,"sampleId":"missing-account","expected":{"valid":true,"failures":[]}}`. The review command compares the label with the archived prediction groups without running the candidates again. The receipt pins the Git ledger snapshot, manifest, selected input and report. Replay runs the selection again with the recorded implementation and execution environment. Proposal also replays selection, requires a mature labeled baseline run for the selected input and checks for intervening changes to development feedback. A unique non-parent candidate can enter a normal trial. Its development runs include observations used in selection. Use a fresh shadow input for production qualification. Include the replay and trial executions when measuring end-to-end cost.

### Learn required fields from reviewed records

On a `data-quality` object, `ta improvement-propose OBJECT --budget 1 --required-fields checks.json` may add or remove required checks you declare. For example, `{"schemaVersion":1,"checks":[{"id":"region-required","field":"region","kind":"required"}]}` permits changing whether a missing region is an error. Supply the complete `expected` output in each development review, including accepted records when available. An absent or null field gives evidence about whether its check belongs in the policy. A field present in every reviewed record supplies no such evidence.

The proposal preserves undeclared checks and other check types. It must reproduce each reviewed result, including the order of failure IDs, and leave a valid policy. Contradictory evidence or an already suitable policy can produce `no-candidate`. The receipt records the declarations and their digest, the feedback digest, field inspections, development executions and candidate attempts. Planning costs appear at `search.requiredFields.planning` for a trial and `requiredFields.planning` for a search without a candidate. Trial and independent promotion gates still apply.

### Reconcile a record with source details

Use a `record-linkage` object to fill missing fields on a JSON record. In its artifact, declare the ID carried by each source detail, the record/detail field pairs allowed to identify the same entity, which record keys currently authorize a fill, and the field pairs allowed to supply missing values. For example, an inventory object can start with this artifact.

```json
{
  "schemaVersion": 1,
  "detailId": "sourceId",
  "keys": [
    { "record": "serial", "detail": "serialNo" },
    { "record": "sku", "detail": "catalogNo" }
  ],
  "enabledKeys": [],
  "fields": [{ "record": "component", "detail": "part" }]
}
```

Pass `{"record":{"serial":"S7","component":null},"details":[{"sourceId":14,"serialNo":"S7","part":"frame"}]}` to `improvement-run`. With the initial empty key set the decision is `review`. Once `serial` has been enabled in an approved version, the same input produces the following output.

```json
{
  "decision": "enrich",
  "matched": 14,
  "record": { "serial": "S7", "component": "frame" },
  "provenance": { "component": { "detailId": 14, "field": "part" } }
}
```

Only absent fields, JSON null and the empty string qualify for a fill. A complete record returns `unchanged`. For an incomplete record, at least one enabled key must be present. Every present declared key, including a disabled key, must identify exactly one and the same detail. Detail IDs must be unique across the supplied rows. Identifiers are safe integers or nonblank strings of up to 256 characters and compare by exact type and value. If a match is missing, ambiguous or conflicting, or its source lacks any required fill value, the result is `review`. Both `unchanged` and `review` preserve the entire input record, set `matched` to null and use empty `provenance`. Source attribution identifies a row and field within the supplied details. The caller establishes the authority and version of that source.

The policy allows up to 16 keys and 64 fill fields. Each input can supply up to 256 detail rows. The serialized input and returned JSON, including field provenance, must each fit within 256 KiB. Malformed input is an execution error. Capture a reviewed decision using `improvement-feedback` with the full expected output, including provenance. With exactly one present declared key, the native proposal method `corrected-record-linkage-keys-v1` can enable or retire it when changing that key reproduces the correction. The generator combines supported changes, checks their effects on all reviewed outputs, and offers at most one candidate. Its receipt counts `reviewedOutputs`, `keyProbes`, and `consistencyChecks` in `search.linkage` (or `linkage` for an unsuccessful search). Scored candidate attempts are counted separately.

Protect conflict, ambiguous and already-correct cases with the ordinary object suite. Independent shadow evidence uses the declared identities of the focal record and all supplied detail rows. Reserve disjoint records and detail pools for development, protected cases and qualification. Renaming an unrelated field or changing the order of the detail rows cannot create independent evidence. `improvement-run`, staged rollout, promotion, feedback correction, replay and rollback use the same local Git ledger as other objects.

### Screened inputs

`ta improvement-run-screened <object> <profile.json> <input.json> [request-id]` projects a bounded local JSON record to the input of a declarative object. The version 1 profile maps output field names to rules. `enum` copies an approved category from the same field name. `presence` checks whether a named `source` is present. `all-true` checks 1–16 distinct `sources` for the Boolean value `true`. A presence or Boolean rule can specify a fixed `marker` string, emitted only when the condition holds. Without a marker those rules emit a Boolean.

`sha256-agreement` compares 2–16 distinct `sources` as case-insensitive SHA-256 hex values. It reports `conflict` for differing valid digests, then `invalid` if any present digest is malformed, then `missing` if a source is absent, or `agree` when all values are present and equal. The screened input contains only the agreement status. Establish receipt provenance separately. Screened receipts and replay use the projected input.

## Collect workflow text for review

`ta --workspace DIR improvement-collect OBJECT sources.json` uses the active routing release's reviewed development failures to select local ticket text. It binds the report to a single Git ledger snapshot. A version 1 manifest has `schemaVersion`, `budget` (1–128 review slots), and `sources`. Supply 1–32 entries such as `{"id":"desk-a","path":"tickets.jsonl","sha256":"<64 lowercase hex digits>"}`. Each path names a regular JSON Lines file next to the manifest. Every line contains exactly a `topic` and a `text` string. UTF-8 and LF or CRLF are supported, including a final record without a newline. Limits are 16 KiB per raw line, 4 KiB per cleaned text, 256 MiB per source, and 512 MiB per collection.

TA normalizes text to Unicode NFC, collapses whitespace and trims it. It keeps topic identity unchanged. The sample ID is the SHA-256 of the UTF-8 encoding of `JSON.stringify([topic, cleanedText])`. Selection excludes texts already recorded for that topic in seed cases or ledger runs. Up to 64 failed topics are ranked by distinct routing feature patterns, with topic order breaking ties. Each takes one turn per pass, visiting samples in ascending digest order. Equal samples use the first occurrence in manifest and line order. The report preserves the source ID, one-based line and byte range (including CR, excluding LF). Collection validates the entire scanned source against its frozen digest before sealing the report. A version 1 request with no reviewed demand opens no corpus files.

A row's `suggestedQueue` comes from agreement among the relevant reviewed failures for that topic. Conflicting or missing queue corrections yield `null`. Use an independent reviewer or oracle before recording feedback. The collector leaves the routing ledger untouched. Its archive contains the source manifest and selected rows. Keep the returned `reportSha256`, the source files, and the ledger with its history for replay. Run `ta --workspace DIR improvement-collect-replay RUN SOURCE_DIRECTORY REPORT_SHA256` to recompute the selection against its original snapshot after the active ledger has advanced.

A version 2 manifest also requires `exploreBudget` from 1 to `budget`. These review slots look for issues in topics outside the current failure set, including when the ledger has no reviewed failures. The collector takes one representative per available topic in SHA-256 order of its UTF-8 name, choosing the lowest sample ID in each topic. Extra exploratory slots use the remaining lowest sample IDs. Unused exploratory slots return to failure-driven selection. Each row records its selection reason. Exploratory rows have a null queue suggestion. The budget counts selected records. The source bytes read and the downstream effect of acting on reviewed labels are separate measurements.

### Review a text collection

`improvement-collect-review <collection-directory> <source-directory> <reviews.json> <review-sha256>` verifies the exact review file digest and replays the collection at its recorded Git snapshot. A version 1 review file names the collection report SHA-256, a reviewer or label source, and an outcome with a reference for every selected sample.

```json
{
  "schemaVersion": 1,
  "collectionReportSha256": "<digest from improvement-collect>",
  "reviewer": "support-review",
  "rows": [
    {"id": "<selected sample id>", "reference": "case-42", "outcome": "route", "queue": "returns"},
    {"id": "<another selected sample id>", "reference": "case-77", "outcome": "unknown"}
  ]
}
```

Use `unknown` when the reference gives no unique queue and `abstain` when the reviewer declines a label. Both consume a reviewed sample. Only a `route` supplies an expected queue. A digest binds bytes. The reviewer and reference fields identify the asserted label source, whose independence needs separate evidence.

The report re-executes the saved workflow release on each retained `{topic,text}` input using the reported evaluator and runtime. It counts confirmed baseline errors, correct and wrong suggestions, missing suggestions on resolved rows, and suggestions whose correctness could not be determined. The original `counts.minimumProjectionErrors` measures how many errors are unavoidable on these reviewed rows when routing by topic alone.

`projectionAudit` groups the resolved rows three ways. The keys are `topic`, `cleanedText` and `topicAndCleanedText`. Each entry gives the total groups, the groups containing a single resolved row, and `minimumErrors`. This last count adds up how many observed labels differ from each group's most frequent label, with ties giving the same error count. Each conflicting group includes one pair of differently labeled sample IDs, review references, queues and source byte ranges in `conflictingPairs`. Use the collection manifest to resolve each source ID and its file digest.

The collection deduplicates by topic and cleaned text. A lookup given every reviewed label can therefore fit each combined key exactly, including when every key occurs only once. An estimate of future routing quality requires separate, independently labeled holdouts. Review writes the report to stdout and leaves the ledger and collection unchanged.

## Train and check a text router

The [shipping example](../fixtures/text-route/training.jsonl) includes the three input files used below. Run the commands in order and substitute the directory and digest printed by the previous step. A caller withholds the review labels until the predictions and their digest have been saved.

```sh
ta text-route-fit training.jsonl
ta text-route-predict FIT_DIRECTORY FIT_SHA256 tickets.jsonl
ta text-route-score PREDICTION_DIRECTORY/predictions.json PREDICTIONS_SHA256 labels.jsonl
ta text-route-score PREDICTION_DIRECTORY/predictions.json PREDICTIONS_SHA256 labels.jsonl --review-bounds
```

Each UTF-8 JSON Lines file accepts 1–8,192 rows and at most 8 MiB. A training record contains an `id`, a nonempty `text` up to 4 KiB, an optional `topic`, and a `queue` string or null. Prediction inputs omit the queue. Labels contain only `id` and `queue`. IDs, topics and queue names are nonempty strings up to 256 UTF-8 bytes. Score requires exactly one label for every prediction, in any order. Use null when there is no unique reference queue. The report gives paired repairs, regressions, accuracy and mean recall across observed reference queues. Both rates are null for an entirely unresolved cohort. A valid measurement returns exit 0, including a loss. Invalid files, changed digests or cohort overlap return exit 2.

Add `--review-bounds` to ask whether the remaining reviews could change which route policy gets more cases right on this cohort. In `reviewBounds`, `observedNetCorrect` is repairs minus regressions. Each unlabeled disagreement can add one, subtract one, or contribute zero. An unlabeled agreement contributes zero to the difference even if both policies are wrong. `minNetCorrect` and `maxNetCorrect` are the resulting endpoints. `direction` is `candidate-ahead` or `baseline-ahead` for a strict lead under every completion, `tied` for exactly zero at both ends, and `undetermined` otherwise. `unresolvedDisagreementIds` lists the reviews that can change this count in prediction order. These bounds apply to paired correct counts on these inputs. Absolute accuracy, per-queue recall and future work need their own evidence. Omitting the flag reproduces the historical score output byte for byte.

The fit directory contains the exact training records, a fit receipt, and two standalone Node.js routing artifacts. `baseline.json` votes by observed topic and falls back to the most frequent training queue for a new topic. `candidate.json` fits multinomial naive Bayes with add-one smoothing to labeled titles. The tokenizer uses Unicode NFKC normalization, lowercasing and consecutive letters or numbers. Word frequency is retained and the optional topic counts once in a distinct namespace. The model uses only known tokens, sums log scores in binary64 arithmetic, breaks equal computed scores by queue name in JavaScript string order and supports up to 128 queues. Rounding can separate mathematically equal likelihoods. Unknown labels reserve the input identity and contribute no votes. The exported objects follow the `coding` improvement contract with entrypoint `route`. Supply only `{text, topic?}` to that entrypoint. Each source must fit the existing 256 KiB coding artifact limit. Training files and extracted vocabulary are present in the fit directory.

Fit, prediction, and feedback have separate inputs. Prediction first regenerates both artifacts from the retained training data and verifies the fit digest. Duplicate IDs or titles with the same normalized word counts are rejected within a batch or across training and prediction, even when topic, punctuation, case or word order changes. The prediction receipt reports candidate feature overlap after removing out-of-vocabulary tokens, counting known topic and word frequencies. `matchedTrainingRows` counts tickets with a vector found in labeled training rows, `repeatedWithinBatchRows` counts repeats after the first occurrence, `distinctPredictionVectors` counts unique vectors, and `noKnownTokensRows` counts empty vectors. All tickets contribute to scoring. Different titles and different vectors can still describe the same incident. Choose independently sourced tasks and time splits when qualifying a release.

To fit the next candidate from the reviewed subset of a blind batch, use the following command.

```sh
ta text-route-update FIT_DIRECTORY FIT_SHA256 PREDICTION_DIRECTORY PREDICTIONS_SHA256 reviewed.jsonl REVIEWED_SHA256
```

Update verifies the parent, reproduces the supplied predictions from their original tickets, and checks the exact reviewed-label digest. It appends only the reviewed inputs in prediction order. The new directory contains both fitted artifacts, cumulative training data, the exact review file and an `update.json` receipt linking parent, predictions, review and child digests. For tickets in the batch that received no review, the child retains SHA-256 fingerprints of IDs and normalized word counts in `unreviewed.sha256`, bound to the child receipt. These fingerprints prevent later descendants from counting the same exposure as fresh. The history file is limited to 8 MiB. Earlier fits without this history protect only the examples in their saved training data. Keep the parent and prediction directories to reproduce that update. Retain the reviewed digest separately from the label file. Evaluate the child on a fresh batch before using it. A score or refit alone leaves the active release unchanged.

### Apply a review that arrives after the next batch

When reviews may arrive several rounds later, save the original blind prediction directory and its digest. Pass `--retain-pending` to the first update that needs delayed reviews. With no answers yet, use a zero-byte labels file and its SHA-256. While this mode is active, each update keeps omitted tickets and tickets explicitly marked `queue: null` available for later review. The descendant fits inherit this setting.

If only some tickets were sent for review, use `--retain-requested` and list each outstanding request as `{"id":"ticket-id","queue":null}`. Resolved rows in the same file can already enter training. Tickets omitted from this file stay in the exposure history and cannot be submitted later as requested reviews. Descendants remember which mode to use. An explicit change of mode applies to new batches and preserves outstanding requests from earlier batches.

```sh
ta text-route-update PARENT_FIT PARENT_SHA PREDICTION_DIR PREDICTION_SHA received.jsonl RECEIVED_SHA --retain-pending
ta text-route-review-late CURRENT_FIT CURRENT_SHA PREDICTION_DIR PREDICTION_SHA late.jsonl LATE_SHA
```

Use the latest fit on your chosen branch as `CURRENT_FIT`, even when several other batches have arrived. Each late file supplies one or more resolved labels for a single earlier prediction packet. The resulting child can be used for the next prediction. The earlier predictions and scores keep their original meaning. An old fit needs an update with `--retain-pending` to start retaining proofs. To reconstruct that history from an earlier point, replay from its archived inputs and keep the new fit as a separate branch.

The fit receipt gives the count in `pending` and the digest in `pendingSha256`. The pending file binds outstanding ticket identities and inputs to their blind prediction packets. Training records and reserved places for outstanding tickets together use the existing 8,192-row allowance. A ticket already present with a null label uses one place. Keep the original packets and their input files. The CLI verifies these bindings before accepting a delayed label. Sending an already resolved ticket against the advanced branch, supplying an unrelated packet, or editing a ticket yields exit 2. Repeating a successful command from the original parent and the same inputs reproduces the child fit digest. The new `update.json` links the parent and child fit digests to the reviewed packet and the label file.

Receiving a confirmed answer and exporting a trained model have separate outcomes. Exit 0 from `text-route-review-late` gives the new fit. If the review is valid but the fitted model exceeds a capacity limit, exit 1 returns `status: "reviews-recorded"`, a reason and `reviewSha256`. The parent remains available. In the returned archive, `reviewed-rows.jsonl` contains the verified tickets and their queues in prediction order, `labels.jsonl` preserves the submitted review bytes, and `review.json` links their digests to the original prediction and parent. You can use those rows to train another candidate or replay the same command to verify the receipt. A recorded review counts as evidence; only a new fit can be evaluated as a model update.

External training, ticket and review files each retain the 8 MiB input limit. A fit with pending-review tracking allows up to 8 MiB for the stored ticket data plus the actual encoded queue fields. This lets a known answer replace a null value at the ordinary file limit. Internal training archives have a hard ceiling of 21,061,632 bytes, including the maximum escaped label for each of 8,192 rows. Exported models retain the 128-queue and 256 KiB source limits.

### Route using a field available at intake

A ticket can arrive through a named desk, mailbox or intake form. To test whether that field improves routing, add an optional `context` string to your training and prediction rows and fit with `--context-policy`. Use a value that existed when the ticket arrived. Keep the final assigned queue in the review labels.

```sh
ta text-route-fit fixtures/text-route/context/training.jsonl --context-policy fixtures/text-route/context/policy.json
ta text-route-predict FIT_DIRECTORY FIT_SHA256 fixtures/text-route/context/tickets.jsonl
ta text-route-score PREDICTION_DIRECTORY/predictions.json PREDICTIONS_SHA256 fixtures/text-route/context/labels.jsonl
```

The [example policy](../fixtures/text-route/context/policy.json) requires three reviewed examples of the exact context and at least two-thirds agreement. Each resolved example casts one vote. A tied vote, an unfamiliar or missing context, or insufficient agreement sends the case to the usual text classifier. The paired baseline always uses that same text classifier, so the score measures what the extra field changed. The example repairs a parcel ticket addressed to accounts and keeps a ticket from a new desk with shipping.

Set `minObservations` to an integer from 1 to 8,192. Set `minAgreement` to an object with positive safe-integer `numerator` and `denominator`, with numerator at most denominator. The policy file accepts up to 4 KiB of UTF-8 JSON. A context is a nonempty string of at most 256 UTF-8 bytes. Omit the field when its value is unavailable. Subsequent `text-route-update` calls keep the policy and recalculate support from the accumulated reviewed examples. Check the resulting child on new tickets.

The fit receipt records the policy and the method `text-route-context@1`. Both exported artifacts take `{text, topic?, context?}`. Prediction also returns `contextDecisionsSha256` for `context-decisions.json`. The file identifies the prediction packet by digest. Each row gives the ticket ID, the number of resolved historical examples, the top vote count, and the reason the context was used or passed over. The reasons are `context-majority`, `missing-context`, `unseen-context`, `tied`, `insufficient-observations`, and `insufficient-agreement`. Refitting checks the decisions against the parent and tickets along with the paired predictions.

## Test whether another round of feedback helps

`ta improvement-learning <campaign.json>` runs an offline catalog of candidate actions against coding, workflow or data-quality cases. The packet supplies the candidates for each round. The learner updates its ordering of action names from development trials. It does not generate these candidates. To run the [synthetic order-routing example](../fixtures/improvement-learning/forward-routing.json) from a checkout, use the following command.

```sh
node src/cli.ts improvement-learning fixtures/improvement-learning/forward-routing.json
```

Version 1 fits the ordering on the initial development rounds and freezes it throughout evaluation. Version 2 uses the same packet fields and runs four comparisons on the same inputs. Specify a strong existing action as `fixedAction`. The `fixed` arm always tries it. The `reset` arm starts each round in catalog order. The `frozen` and `learning` arms share the exact seed trials. Once evaluation starts, only `learning` carries forward accepted and rejected trials from each round's `developmentCases`. The independent `cases` score the selected artifact once. Their answers never change the ordering. An error or timeout earns no action credit.

Read `comparisons` for the entire holdout period. Read `continuation.comparisons.frozen` to see what new feedback added after the seed. That window starts at the **second holdout round**, the first opportunity to use feedback from an earlier holdout round. Check the same window against `fixed` and `reset`. In the example, the learner uses one fewer evaluation than the frozen method in July and ties the fixed method. Evaluation counts include search and independent checks. Wall times are local measurements. A lower count alone establishes neither a time saving nor a production benefit.

Version 2 comparisons include `pairedCases` with repairs, regressions, protected regressions and the first affected protected case. Missing evaluations have separate counts, including protected cases only the control scored. At equal round acceptance, differences in validation coverage or paired case outcomes take precedence over an evaluation-count saving. A repeated artifact that disagrees with itself on the same suite makes the comparison inconclusive. The command archives its packet and report. Activation requires a separate qualification.

Case IDs must be unique throughout the packet. Version 2 checks workflow identity using priority, requested queue, topic and the presence of an order ID. For data quality, a pair must differ on at least one field declared by valid candidates in **each** of the two rounds. Coding uses canonical JSON of the full input. Independently sourced cases still need external review. Changing an ignored field in arbitrary user code can make its JSON distinct while leaving the actual task the same.

### Find mistakes shared by the whole catalog

Run `ta improvement-learning-audit <run-directory> <packet-sha256>` with the digest from the original campaign. It independently reruns all distinct catalog artifacts on the archived holdout cases, including trusted coding candidates that the original search did not select. It reads the sealed packet and returns a retrospective report. Its results do not feed back into the learner. Save stdout to retain the audit.

`holdout.rounds` counts whole rounds one action could pass. `bestSingleActionCases` allows one choice per round and counts correct cases. `individuallyReachableCases` allows a different choice for each case. Lower and upper bounds can differ when an evaluation fails or times out. Inspect each round's case IDs for `common-failure` and `unknown`. Aliased programs share one evaluation. The per-suite deadline is capped by the remaining 120-second evaluation budget. An unattempted program cannot establish a shared failure. Version 2 also reports the continuation window.

## Propose workflow rules from dated notices

An operator can publish a reviewed interpretation of a notice or a mapping for a structured feed. `workflow-notices` compiles the material available at a specified UTC instant into an ordinary workflow candidate. Run the [runner status example](../fixtures/workflow-notices/manifest.json) from a checkout to read two synthetic JSONL records.

```sh
node src/cli.ts workflow-notices fixtures/workflow-notices/manifest.json \
  a4275fce64e860c4a52bfea47e8f9b26eb74c68f61282530b4cc13b5a34effe8 \
  2025-04-07T09:00:00Z
```

The version 1 manifest binds the `base` workflow, `matchFields`, and the source inventory. Each source has a unique `id`, an HTTPS `url` for attribution, an inclusive `availableAt`, and two neighboring files. `file` and `sha256` identify the source bytes. `changesFile` and `changesSha256` identify the review or mapping. Both filenames must be plain basenames. Use UTC with an explicit second, including for the command's cutoff. Later sources and their change files are never opened. The sealed manifest still contains their descriptors. For blind trials, freeze the inventory as it was known at the decision date.

* For prose, each reviewed entry in the changes array supplies `id`, `when`, `then`, `byteOffset`, `sizeBytes` and `quoteSha256`. The cited span must be nonblank UTF-8 in the exact source bytes. The reviewer owns the interpretation and the date claim. Independently establish the availability of that source version. For retrospective studies, disclose when the interpretation was made.
* For JSONL, use a fixed [mapping](../fixtures/workflow-notices/mapping.json) with `idField`, `whenFields`, `actionField` and `actions`. The compiler derives one assertion per record and cites the original line bytes. Unknown state values and missing input fields stop compilation. An optional `supersedesField` can name the source column containing prior assertion IDs.
* Every condition must supply exactly the manifest's match fields. The resulting rules match strict values and precede the base rules. A condition covering one field can override a more specific base rule. Include all fields needed for the intended scope and qualify protected behavior before activation. An exact base condition is replaced. All other base rules retain their relative order.
* Conflicting eligible assertions block the entire candidate (exit 1). To replace a prior assertion, name its ID in `supersedes`. It must concern the same condition and be strictly earlier. Correcting one branch leaves other active assertions in force. Input or digest errors exit 2. There are at most 128 sources, 256 assertions per source, 1,024 eligible assertions total and 128 output rules. Source files must fit 4 MiB each, change files 256 KiB each, and total input 16 MiB including the manifest.

The returned `receiptSha256` binds the decisions, source and review digests, citation byte ranges and candidate digest. Keep it separately. A ready archive includes `artifact.json`. A conflict archive identifies its witnesses. Move either archive and run `ta workflow-notices-replay <directory> <receipt-sha256>` to verify the outcome from the enclosed evidence. Reproducing a blocked decision exits 0 and reports `status: "blocked"`.

To submit a verified ready candidate to a Git-backed workflow, run `ta --workspace <workspace> improvement-propose-notices <object> <notice-directory> <receipt-sha256>`. The current release must match the notice base. The native proposal search uses the current corrected development feedback and records the receipt digest in its method. Qualification, protected cases, independent shadow feedback and rollback use the normal workflow lifecycle. Keep the notice archive alongside the ledger for source replay.

## Production rollout

For a production-profile object, `improvement-stage` returns the `rolloutId`, `trialId`, and `parent` for a shadow phase. `improvement-shadow` accepts that rollout ID and a caller request ID. It returns the `attemptId`, the measured `outcome`, and a standard `run` receipt. An execution-arm failure uses exit 1. A failure before the run receipt uses exit 2 and a diagnostic. While the rollout is open, a retry for the same input returns a completed attempt with its recorded run.

`improvement-rollout-status` exposes `schemaVersion: 1`, `phase`, `status`, `reasons` and the `attempts` summary. Exit 1 reports a blocked rollout. Exit 0 on a shadow phase means the recorded attempts meet the stage limits. The promotion command separately checks mature paired outcomes and replays them before changing the active release. A successful production release records `rolloutId` and `qualificationSha256`. `improvement-pause` closes a shadow rollout by ID. Use a fresh rollout to resume shadow sampling.

## Stability and upgrades

The documented invocation, exit conditions and required run receipt fields above are the maintained automation interface. The version 1 improvement-health report exposes `schemaVersion`, `status`, `reasons` and the `runs` summary. Reason codes can be added. Existing receipts remain inspectable after upgrading. Production-profile promotions require a rollout. An operator can explicitly requalify a previous promotion or seed if its execution binding changed. Retain a pre-upgrade backup and its original executable for a binary downgrade. Experimental analyzer claims and implementation-specific Git refs can change with release notes. [Operating guide](production-operations.md)

## Learn when to switch methods

Use a paired history to learn one threshold for choosing between two methods. Both methods can be programs, or they can be operational policies such as routing by addressee and classifying the ticket text. Supply features observable when the choice must be made. Keep the independent verdicts and measured costs for each method separate from the next batch of inputs.

```sh
ta rule-fit spec.json history.jsonl
ta rule-predict FIT_DIR FIT_SHA cases.jsonl
ta rule-update FIT_DIR FIT_SHA PRED_DIR PRED_SHA reviews.jsonl REVIEWS_SHA
```

For a runnable example, execute `node examples/learned-rule-demo.mjs` from the source checkout or the installed package directory. The example compares two actual programs that intersect sorted lists. The output gives the directory containing the labeled development data, blind predictions, rules and update receipts.

The spec is a UTF-8 JSON object such as `{"schemaVersion":1,"baseline":"merge","alternative":"binary","features":["lengthRatio"],"costUnit":"key-comparisons","minSupport":3,"maxRegressions":0}`. Set 1–32 distinct feature names. Use different method names and one additive cost unit for both methods. Each UTF-8 JSON Lines case contains a unique `id`, a lowercase SHA-256 fingerprint of the source task in `cohortSha256`, and a `features` object with an exact safe integer or null for every declared feature. The caller computes the fingerprint from a consistent representation of the underlying task independently of its label. An empty initial history gives the baseline rule.

A history row adds `baseline` and `alternative`, each containing `passed` (boolean or null) and `cost` (nonnegative safe integer or null). A prediction input has only the case fields. A review row contains only `id`, `baseline` and `alternative`. TA learns from the paired measurements you supply. Measuring both methods, or obtaining a human verdict on both, has its own cost.

The learner evaluates inclusive upper and lower cutoffs at the observed values of each feature; a missing value selects the baseline. For the rows it would switch, it requires the declared minimum number of pairs with both verdicts known and caps the maximum possible number of regressions. Unknown verdicts are treated independently. A candidate must increase the worst-case net number correct, or tie on that lower bound and have strictly lower known total cost. Rules are ranked by that lower bound, then by fully measured cost (lower is better), fewer switches, feature order, `<=` before `>=`, and smaller cutoff. When none qualifies, TA keeps the baseline. These bounds describe the training evidence. Score subsequent tasks independently before adopting a rule.

The fit receipt identifies the spec, history, lineage and portable `rule.json` by digest. It reports the switched count, known pairs, lower net gain, maximum possible regressions and exact cost difference (decimal string or null). The JSON rule names both methods and gives its feature, operator and cutoff. A blind batch produces `predictions.json` with each case ID, source fingerprint and selected method. Prediction rechecks the fit against its archived data.

Update against the fit that issued a prediction to register the batch. Omitted reviews stay outstanding. If answers or costs arrive later, use the current fit and the original prediction directory and digest. TA checks that the case was registered on this lineage. A later review can add previously unknown evidence; a known verdict or cost cannot be replaced. Reusing a previously exposed ID or task fingerprint as a new case is rejected. An update records `change.status`. If the parent and child would choose different methods on some supported feature input, `change.witness` gives such an input and both choices. `equivalent` means the rules choose identically for every admissible combination of integer and missing values. A witness identifies a change in behavior; an independent task must establish its value.

The spec is limited to 32 KiB, an input line to 64 KiB, each batch to 8 MiB and 8,192 rows, accumulated training history to 8 MiB and 8,192 rows, and learning lineage to 32,768 distinct exposures. A full lineage can still predict new tasks and receive outstanding feedback within the remaining training capacity. When a verified nonempty review exceeds a training or lineage limit, `rule-update` exits 1 with `status: "reviews-recorded"`. The evidence archive includes the submitted `reviews.jsonl`, the verified `reviewed-rows.jsonl` in prediction order, and `review.json` linking the files to the parent and prediction. The parent remains usable. A successful fit, prediction or update exits 0. Invalid input exits 2. Fits, predictions and updates write immutable local archives.

## Compare a method across successive rounds

`ta method-compare <protocol.json> <protocol-sha256> <observations.json> <observations-sha256>` reads independent task verdicts from disk. Add `--references <references.json> <references-sha256>` to score recorded outputs against a separate answer file. Both forms print a deterministic JSON report to stdout. Exit 0 means the comparison was scored, including ties, losses and unresolved comparisons. Invalid input exits 2. The command has no activation or ledger side effects.

1. Before scoring, register the methods, cost units and eligible tasks. The protocol has `schemaVersion: 1`, `arms: [{id,role}]`, `costUnits: [unit]` and `rounds: [{id,tasks:[{id,cohortSha256}]}]`. Include one method that learns across rounds (`inherited`), one that restarts (`reset`), one frozen after initial learning (`frozen`), and at least one independently chosen strong comparator (`reference`). A cohort digest should identify the underlying task across re-deliveries. TA checks for repeated IDs and digests across all rounds. The study owner establishes how those identities were obtained.
2. Bind the observation file to the protocol with `schemaVersion: 1` and `protocolSha256`. Include `setupCosts` and one entry per registered round in `rounds: [{id,costs,outcomes}]`. Both cost tables have the shape `{armId:{unit: countOrNull}}`. Enter each arm’s actual preparation and round costs separately in the original units, including failed attempts. Record an unmeasured cost as JSON null. When methods share labels, each column can show the inputs needed to run that method alone. Adding such columns would count the shared labels several times.
3. For reviewed verdicts, each outcome has `{id,passed:{armId:true|false|null}}` and names every arm. A missing verdict uses null. In exact-output mode, supply `{id,results:{armId:{status:"returned",output:value}}}`. A failed execution uses `{status:"failed"}` and scores as a failure. Use `{status:"unscored"}` for an unknown outcome. The separate references file has `schemaVersion: 1`, both `protocolSha256` and `observationsSha256`, and `labels: [{id,expected}]`. A reference may be JSON null. Omit the label entry while the answer is unknown. Every registered task must still appear in the observations.
4. Supply the SHA-256 of each file’s exact bytes. Preserve the protocol digest before observing outcomes, and record the observations digest before opening answers. A digest binds content. Evidence for the ordering of these steps and the independence of the reviewer comes from the experiment. File order may differ from registration order. The report follows registration order.

Exact comparison ignores JSON object key order, preserves array order and compares finite numbers at the Node.js JSON parser’s precision. Use strings to preserve digits beyond that precision. An exact output or reference supports up to 65,536 JSON values and nesting to depth 64. Files are bounded to 16 MiB each. The protocol allows 4–16 arms, 1–32 cost units, 2–256 rounds, up to 20,000 distinct tasks in total, and up to 256 strata. Empty rounds are retained. Identifiers begin with an ASCII letter or digit and may then include letters, digits, hyphens, underscores, periods and colons, up to 128 characters. Nonnegative cost counts and their totals must fit a JavaScript safe integer.

Each control gets its own paired result. `fixed` counts tasks that only the inherited method passed. `regressed` counts tasks that only the control passed. `net.lower` and `net.upper` bound their difference over all unresolved outcomes on the registered tasks. These are finite-cohort bounds. Identical returned values have net difference zero for any shared answer. `witnesses.unresolved` lists tasks with one or more unknown verdicts. `witnesses.uncertainNet` lists the subset whose outcome could change the net count. The report retains preparation cost, measured subtotal and missing entries per unit. A missing count leaves its corresponding total null.

To weight task groups equally, give every registered task a `stratum`, or provide it with every reference label. Choose a single source of groups. When the group would reveal the answer, supply it only with the independent labels, after predictions are sealed. The report identifies the source and gives both per-group effects and `equalStratumNetRate`, the mean of the groups’ paired pass-rate differences. Interpret the report against the study’s predeclared quality, cost and protected-case criteria. [Pilot protocol](pilot-protocol.md)

### Evaluate a preregistered adoption policy

Freeze a separate UTF-8 JSON policy before opening the evaluation results. Register its exact SHA-256 as `policySha256` in a version 2 comparison protocol. The task and arm registration follow the version 1 format. Observation and reference files still use version 1 and bind to the exact protocol and observation bytes. Run the same command with `--policy policy.json`. Add `--require-met` in automation to print the full report and exit 1 on an unmet threshold or insufficient evidence. Exit 2 identifies invalid files, a digest mismatch or invalid command arguments.

For example, a team may require the learning method to deliver two correct tasks, win at least one round against both learning controls, keep a particular billing task working, and incur no more than two additional reviews. Here `reset`, `frozen` and `current` are the three registered control IDs. The reported reviewer time is outside the policy in this example.

```json
{
  "schemaVersion": 1,
  "minPassed": 2,
  "minNonemptyRounds": 2,
  "protectedTasks": ["billing-1"],
  "protectedStrata": [{"id":"billing","minTasks":1}],
  "maxTotalCost": {"reviews":20,"reviewer-seconds":null},
  "controls": {
    "reset": {"minNetGain":1,"minWinningRounds":1,"maxExtraCost":{"reviews":2,"reviewer-seconds":null}},
    "frozen": {"minNetGain":1,"minWinningRounds":1,"maxExtraCost":{"reviews":2,"reviewer-seconds":null}},
    "current": {"minNetGain":0,"minWinningRounds":0,"maxExtraCost":{"reviews":0,"reviewer-seconds":null}}
  }
}
```

The policy must name every registered control and include every cost unit in each cost table. A null threshold leaves that unit outside that check. Each comparison requires at least one absolute or relative cost limit. Relative limits compare the learner’s total with the control’s total, including preparation and failed work. A negative limit requires a saving. Against reset and frozen, specify a positive net gain or a strict cost saving. Every control must meet its nonnegative minimum net gain. An efficiency-only policy can set `minNetGain` and `minWinningRounds` to zero and require a negative relative cost limit.

`decision.checks` records each criterion, limit, observed bounds and status. `met` requires sufficient observations and support for every condition on this registered cohort. `unmet` means at least one condition was demonstrably violated. Otherwise the decision is `insufficient`. Required costs need complete measurements to pass. Their known subtotal can already prove a cap was exceeded. Protected tasks must pass in absolute terms. Each protected group needs its registered minimum sample size and a nonnegative net gain against every control. Missing groups or too few nonempty rounds yield insufficient coverage. These bounds describe the registered tasks. Independent tests on later tasks establish whether a method’s gain transfers.

Use `--coverage` with either protocol version to see which tasks any available method can solve. `coverage.commonFailureIds` identifies tasks on which every arm has a recorded failure. `coverage.pooled.oraclePasses` bounds the success count of a selector that could always pick a correct arm if one exists. `coverage.switchGain` bounds how many extra tasks that ideal selector could solve over each arm. Unscored results remain uncertain. Two identical unlabeled predictions always receive the same verdict. This comparison helps distinguish tasks where choosing a different method could help from tasks that require another candidate or new information.
