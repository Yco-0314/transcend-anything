"""Independent enumeration of the fitted trees and all forward validation choices."""
import argparse
from functools import cache
from hashlib import sha256
import json
from pathlib import Path

ARMS = ("frozen", "cumulative", "recent")
METRICS = ("failures", "calls", "frames")
ZERO = (0, 0, 0)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def add(left, right):
    return tuple(x + y for x, y in zip(left, right, strict=True))


def action_score(outcome):
    return (int(not outcome["qualified"]), outcome["calls"], outcome["frames"])


def truth_tables(features):
    """Keep the simplest representative for each function; break ties in predefined feature order."""
    contexts = 1 << len(features)
    full = (1 << contexts) - 1
    columns = {f: sum(1 << i for i in range(contexts) if i & (1 << j)) for j, f in enumerate(features)}

    @cache
    def enumerate_trees(available, depth):
        choices = [(0, 0, {"action": "reset"}), (full, 0, {"action": "inherit"})]
        if depth:
            for feature in available:
                children = enumerate_trees(tuple(f for f in available if f != feature), depth - 1)
                column = columns[feature]
                for no_mask, no_size, no in children:
                    for yes_mask, yes_size, yes in children:
                        mask = (no_mask & (full ^ column)) | (yes_mask & column)
                        choices.append((mask, 1 + no_size + yes_size, {"feature": feature, "no": no, "yes": yes}))
        return choices

    best = {}
    for index, (mask, size, tree) in enumerate(enumerate_trees(tuple(features), 2)):
        if mask not in best or size < best[mask][0]:
            best[mask] = (size, mask.bit_count(), index, tree)
    return best


def verify(history_file, report_file):
    raw = history_file.read_bytes()
    history = json.loads(raw)
    report = json.loads(report_file.read_bytes())
    require(report["historySha256"] == sha256(raw).hexdigest(), "Different history bytes.")
    features = history["features"]
    batches = history["batches"]
    ids = [row["id"] for b in batches for row in b["rows"]]
    sources = [row["cohortSha256"] for b in batches for row in b["rows"]]
    require(len(set(ids)) == len(set(sources)) == len(ids), "Repeated historical case or source.")
    require(len(report["validation"]) == len(batches) - 1, "Missing or surplus validation fold.")
    tables = truth_tables(features)

    def bit(row):
        return 1 << sum(int(row["context"][f]) << j for j, f in enumerate(features))

    def score(mask, rows):
        total = ZERO
        for row in rows:
            total = add(total, action_score(row["inherit" if mask & bit(row) else "reset"]))
        return total

    @cache
    def fit(start, stop):
        rows = [r for batch in batches[start:stop] for r in batch["rows"]]
        # Accumulate changes from the all-reset rule, once for each occupied context.
        base = score(0, rows)
        delta = {}
        for r in rows:
            left, right = (action_score(r[k]) for k in ("inherit", "reset"))
            k = bit(r)
            delta[k] = add(delta.get(k, ZERO), tuple(a - b for a, b in zip(left, right, strict=True)))

        def ranking(mask):
            total = base
            for k, change in delta.items():
                if mask & k:
                    total = add(total, change)
            return (*total, *tables[mask][:3])

        winner = min(tables, key=ranking)
        return winner, rows

    def interval(arm, limit):
        return (0, 1) if arm == "frozen" else (0, limit) if arm == "cumulative" else (limit - 1, limit)

    def named(score_tuple):
        return dict(zip(METRICS, score_tuple, strict=True))

    totals = dict.fromkeys(ARMS, ZERO)
    adaptive = ZERO
    chosen = []
    for i, batch in enumerate(batches[1:], 1):
        before = min(ARMS, key=totals.get)
        fold = {}
        for arm in ARMS:
            mask, _ = fit(*interval(arm, i))
            fold[arm] = score(mask, batch["rows"])
            totals[arm] = add(totals[arm], fold[arm])
        adaptive = add(adaptive, fold[before])
        saved = report["validation"][i - 1]
        require(saved["batchId"] == batch["id"] and saved["rows"] == len(batch["rows"])
                and saved["selectedBeforeReview"] == before and saved["scores"] == {k: named(v) for k, v in fold.items()},
                "A historical forecast, score, or validation population differs.")
        chosen.append(before)
    selected = min(ARMS, key=totals.get)
    require(report["selected"] == selected and report["totals"] == {k: named(v) for k, v in totals.items()}
            and report["adaptiveTotals"] == named(adaptive), "Final strategy or cost differs.")
    mask, rows = fit(*interval(selected, len(batches)))
    model = report["model"]
    require(model["rows"] == len(rows) and model["features"] == features and model["score"] == named(score(mask, rows))
            and model["tree"] == tables[mask][3], "Final model differs from exhaustive optimum.")
    training_rows = [{"id": r["id"], "context": {f: r["context"][f] for f in features},
                      **{a: {k: r[a][k] for k in ("qualified", "calls", "frames")} for a in ("reset", "inherit")}} for r in rows]
    packet = {"schemaVersion": 1, "features": features, "rows": training_rows}
    require(model["trainingSha256"] == sha256(encoded(packet)).hexdigest(), "Different final training rows.")
    model_body = {k: model[k] for k in ("schemaVersion", "method", "trainingSha256", "rows", "features", "score", "tree")}
    model_body["score"] = named(score(mask, rows))
    model_body["tree"] = tables[mask][3]
    require(model["modelSha256"] == sha256(encoded(model_body)).hexdigest(), "Different model digest.")
    return {"batches": len(batches), "distinctHistoricalTasks": len(ids), "truthTables": len(tables),
            "checkedFolds": len(chosen), "strategiesBeforeReview": chosen, "nextStrategy": selected,
            "historySha256": sha256(raw).hexdigest(), "modelSha256": model["modelSha256"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("history", type=Path)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    print(json.dumps(verify(args.history, args.report), sort_keys=True))
