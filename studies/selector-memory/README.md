# Which previous reviews should a dispatcher keep?

An audio editor wants exact, signed 16-bit conversion with fewer calls to native converters. A question-routing desk wants fewer department errors and fewer title classifications. Both can use the same method selector to decide whether to train on the first batch, all available batches or only the most recent batch. These experiments kept both incumbents.

| Task and scoring population | Automatic history selection | Frozen initial history | Fixed operating rule |
| --- | --- | --- | --- |
| 48 fresh 48 kHz mono audio files | 48 exact, 8 native calls | 48 exact, 8 calls | 48 exact, 8 calls |
| 404 historical UK parliamentary questions, 398 known answers | 313 correct, 107 title calls | 306 correct, 95 calls | 310 correct, 124 calls |

The two audio stages each included 24 files. The first used noise with peaks and the second used dithered triangular waves. Native references came from macOS arm64 vDSP and FFmpeg. Always using the fit gave incorrect bytes on eight files. The automatically selected and fixed routing policies referred precisely those eight files. All 16 protected FFmpeg files were exact. Training after the first stage required native measurements on all 24 of its files. Including that acquisition raises the cost of the updating policy to 28 calls across both stages. Freezing costs eight. The feedback did not change a second-stage referral. [Registration](pcm-protocol.md) · [Original per-stage totals and acquisition costs](pcm-summary.json)

The parliamentary backtest covered six dates chosen in advance. TA selected cumulative history on the first date and the most recent history on the remaining five. Every question received a prediction. Six had no eligible answer at the scoring deadline. Against the frozen comparator the adaptive policy corrected eleven and regressed four, using twelve more title classifications. Against the fixed rule it corrected six and regressed three, using seventeen fewer classifications. The adoption gate required a gain against both controls without introducing another cost. The historical sample provides no direct observation of actual departmental processing time. [Registration](business-protocol.md) · [Sampling and review dates](business-archive/business-acquisition.json) · [Forecasts](business-archive/business-forecasts.json) · [Scores](business-archive/business-results.json)

## Reproduce the comparison offline

Use Node 24.22.1 and Python 3.11 or later. From a checkout containing this study, install the package in a fresh directory. Building from source requires the lockfile dependencies. With a populated npm cache these commands work offline.

```sh
work=$(mktemp -d)
mkdir -p "$work/package" "$work/consumer"
npm ci --offline --no-audit --no-fund
npm pack --offline --json --pack-destination "$work/package" > "$work/pack.json"
archive=$(node -p 'require(process.argv[1])[0].filename' "$work/pack.json")
npm install --prefix "$work/consumer" --offline --ignore-scripts --no-audit --no-fund "$work/package/$archive"
python3 -B studies/selector-memory/replay.py "$work/consumer/node_modules/transcend-anything/examples/method-selector.mjs"
```

The replay starts from the sealed 156-row audio history. It rebuilds all models, converts the 48 inputs using the installed PCM adapter, compares every sample against the original native measurements and checks all ten arms' per-file outcomes. It uses the resulting first-stage feedback to reconstruct the second-stage history and verifies that history against the digest recorded before scoring. Raw native *outputs* are included. The replay does not launch the original native converters or measure their latency again. The initial 156 rows contain archived paired reviews. Their antecedent native outputs are outside this replay. [Initial history](pcm-seed-history.json) · [First-stage predictions](pcm-A-seal.json) · [First-stage observations](pcm-A-answers.json) · [Second-stage predictions](pcm-B-seal.json) · [Second-stage observations](pcm-B-answers.json)

The same command reconstructs both departmental experts and all six dated fits from the anonymized intake and answer archives. It verifies all predictions, dates, choices, scores and adoption decisions, and runs an independent rational-arithmetic scorer. One additional post-hoc comparison freezes the entire decision tree at the first evaluation date. The adaptive policy gains three correct and uses seven fewer title classifications against that comparator. This control was added after scoring and does not alter the registered adoption gate. [Independent scoring](business-audit.py) · [First-day control](business-archive/business-first-day.json)

Two program identities are recorded. Historical forecasts keep the SHA-256 of the selector originally used; replay reports the SHA-256 of the installed selector actually run. Business comparison excludes only that program identity and the forecast digest derived from it. The complete per-date adaptation reports, including model and training hashes, must agree. The original forecast archive is bound separately to its recorded score digest. [Portable replay](replay.py) · [Exhaustive tree audit](audit.py)

Codex supplied the protocols, feature definitions, baseline strategies and review code. The installed TA method selector fitted the dispatch trees and chose the training history.

Contains Parliamentary information licensed under the Open Parliament Licence v3.0. [UK Parliament Written Questions API](https://questions-statements-api.parliament.uk/index.html) · [Open Parliament Licence v3.0](https://www.parliament.uk/site-information/copyright-parliament/open-parliament-licence/)
