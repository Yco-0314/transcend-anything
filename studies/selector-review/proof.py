"""Black-box label omission check against independent exhaustive trees and every common-label completion."""

import argparse
from copy import deepcopy
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory


ARMS = ("frozen", "cumulative", "recent")
ACTIONS = ("reset", "inherit")
FEATURES = ["split", "alternate"]
FAMILIES = {
    "seed": [-3, 3, -1, 3, -1],
    "accumulate": [-1, 3, -1, 3, -1],
    "switch": [-3, -3, 1, 1, 1],
}


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def row(name, context, predictions, costs, truth):
    return {
        "id": name, "cohortSha256": sha256(name.encode()).hexdigest(),
        "context": dict(zip(FEATURES, context, strict=True)),
        **{a: {"prediction": pred, "calls": calls, "frames": frames}
           for a, pred, (calls, frames) in zip(ACTIONS, predictions, costs, strict=True)},
        "truth": truth,
    }


def sequence(family):
    batches = []
    for day, count in enumerate(FAMILIES[family]):
        prefix = f"{family}-{day}"
        rows = [row(f"{prefix}-diff-{i}", (False, False), ("A", "B"), ((0, 0), (0, 0)),
                    "B" if count > 0 else "A") for i in range(abs(count))]
        # A known common error and an unreviewed agreement. Both experts have known costs.
        rows.append(row(f"{prefix}-wrong", (False, True), ("X", "X"), ((1, 2), (2, 0)), "Y"))
        rows.append(row(f"{prefix}-agree", (True, bool(day % 2)), ("X", "X"),
                        ((3, 1), (1, 4)) if day % 2 == 0 else ((1, 7), (1, 1)), None))
        batches.append({"id": prefix, "rows": rows})
    return {"schemaVersion": 1, "features": FEATURES, "batches": batches}


def trees(features, depth):
    yield {"action": "reset"}
    yield {"action": "inherit"}
    if depth:
        for feat in features:
            children = list(trees([f for f in features if f != feat], depth - 1))
            for no, yes in product(children, repeat=2):
                yield {"feature": feat, "no": no, "yes": yes}


def action(tree, ctx):
    while "feature" in tree:
        tree = tree["yes" if ctx[tree["feature"]] else "no"]
    return tree["action"]


def splits(tree):
    return 0 if "action" in tree else 1 + splits(tree["no"]) + splits(tree["yes"])


def score(tree, rows):
    failures = calls = frames = 0
    for r in rows:
        pred = r[action(tree, r["context"])]
        failures += int(pred["prediction"] != r["truth"])
        calls += pred["calls"]
        frames += pred["frames"]
    return (failures, calls, frames)


def fit(rows, candidates):
    return min(candidates, key=lambda pair: (*score(pair[0], rows), *pair[1]))[0]


def candidates():
    contexts = [dict(zip(FEATURES, v, strict=True)) for v in product([False, True], repeat=len(FEATURES))]
    # Tie order matches the documented default leaf and stable feature order.
    return [(t, (splits(t), sum(action(t, c) == "inherit" for c in contexts), i))
            for i, t in enumerate(trees(FEATURES, 2))]


def oracle(history, pool):
    batches = history["batches"]
    scores = {}
    totals = {a: (0, 0, 0) for a in ARMS}
    adaptive = (0, 0, 0)
    decisions = []
    for end in range(1, len(batches) + 1):
        train = [b["rows"] for b in batches[:end]]
        data = {"frozen": train[0], "recent": train[-1], "cumulative": sum(train, [])}
        models = {a: fit(rows, pool) for a, rows in data.items()}
        choice = min(ARMS, key=totals.get)
        if end == len(batches):
            scores["fit"] = score(models[choice], data[choice])
            return decisions, choice, models[choice], {**scores, **totals, "adaptive": adaptive}
        decisions.append(choice)
        for a in ARMS:
            value = score(models[a], batches[end]["rows"])
            scores[f"{end}-{a}"] = value
            totals[a] = tuple(x + y for x, y in zip(totals[a], value, strict=True))
            if a == choice:
                adaptive = tuple(x + y for x, y in zip(adaptive, value, strict=True))


def score_slots(report):
    slots = {**report["totals"], "adaptive": report["adaptiveTotals"], "fit": report["model"]["score"]}
    for day, validation in enumerate(report["validation"], 1):
        for a in ARMS:
            slots[f"{day}-{a}"] = validation["scores"][a]
    return slots


def shared_errors(history, answers, selected):
    by_batch = [sum(answers.get(r["id"]) == "OTHER" for r in b["rows"]) for b in history["batches"]]
    training = {"frozen": by_batch[0], "cumulative": sum(by_batch), "recent": by_batch[-1]}
    validation = sum(by_batch[1:])
    return {"fit": training[selected], "adaptive": validation, **dict.fromkeys(ARMS, validation),
            **{f"{i}-{a}": n for i, n in enumerate(by_batch[1:], 1) for a in ARMS}}


def run_case(history, cli, pool):
    sparse = cli("adapt-labels", history)
    actual = ([v["selectedBeforeReview"] for v in sparse["validation"]], sparse["selected"], sparse["model"]["tree"])
    bounds = score_slots(sparse)
    common = [r["id"] for b in history["batches"] for r in b["rows"] if r["truth"] is None]
    extremes = {key: set() for key in bounds}
    completed = 0
    for values in product(("X", "OTHER"), repeat=len(common)):
        answers = dict(zip(common, values, strict=True))
        full = deepcopy(history)
        for b in full["batches"]:
            for r in b["rows"]:
                if r["truth"] is None:
                    check(r["reset"]["prediction"] == r["inherit"]["prediction"] == "X", "unpaired omission")
                    r["truth"] = answers[r["id"]]
        forward, selected, tree, scores = oracle(full, pool)
        check((forward, selected, tree) == actual, "strategy or tree differs under completion")
        offsets = shared_errors(history, answers, selected)
        for name, (failures, calls, frames) in scores.items():
            b = bounds[name]
            check((b["calls"], b["frames"]) == (calls, frames), f"lost action costs in {name}")
            check(failures == b["failureBounds"]["min"] + offsets[name], f"shared loss differs in {name}")
            extremes[name].add(failures)
        completed += 1
    for name, seen in extremes.items():
        expected = bounds[name]["failureBounds"]
        check(seen == set(range(expected["min"], expected["max"] + 1)), f"loose or invalid bounds for {name}")
    return {"completions": completed, "scoreSlotsPerCompletion": len(bounds), "selectedBeforeReview": actual[0],
            "selected": actual[1], "tree": actual[2], "boundsOnAdaptiveFailures": bounds["adaptive"]["failureBounds"]}


def special_cases(cli, pool):
    # Dropping equal rows entirely can flip decisions on call count, and again on frames at equal calls.
    costs_checked = {}
    for metric, costs in [("calls", ((3, 0), (1, 9))), ("frames", ((1, 7), (1, 2)))]:
        a = row("known", (False, False), ("A", "B"), ((0, 0), (0, 0)), "OTHER")
        b = row("agree", (False, False), ("X", "X"), costs, None)
        packet = {"schemaVersion": 1, "features": FEATURES, "batches": [{"id": "one", "rows": [a, b]}]}
        result = run_case(packet, cli, pool)
        packet["batches"][0]["rows"].pop()
        omitted = cli("adapt-labels", packet)
        check(result["tree"] == {"action": "inherit"} and omitted["model"]["tree"] == {"action": "reset"},
              f"{metric} witness did not distinguish omission")
        costs_checked[metric] = {"retained": "inherit", "dropped": "reset"}

    # The dates are controlled by the external source. Supply exactly the same eligible cohort to both arms.
    date_rows = [(1, row("mature", (False, False), ("X", "X"), ((1, 0), (0, 0)), None)),
                 (3, row("arrived", (False, False), ("A", "B"), ((0, 0), (0, 0)), None))]
    def latest(cutoff):
        return {"schemaVersion": 1, "features": FEATURES,
                "batches": [{"id": "known-cohort", "rows": [deepcopy(r) for day, r in date_rows if day <= cutoff]}]}

    first = cli("adapt-labels", latest(1))
    check(first["model"]["tree"] == {"action": "inherit"}, "incorrect early cohort")
    pending = cli("adapt-labels", latest(3), expected=1)
    check(pending["status"] == "needs-review" and pending["reviews"]["required"] == ["arrived"]
          and all(k not in pending for k in ("model", "totals", "selected", "adaptiveTotals", "validation")),
          "unresolved disagreement was silently counted as neutral")
    choices = {}
    for label in ("A", "B", "OTHER"):
        packet = latest(3)
        packet["batches"][0]["rows"][1]["truth"] = label
        report = cli("adapt-labels", packet)
        choices[label] = report["model"]["tree"]["action"]
        run_case(packet, cli, pool)
    check(choices == {"A": "reset", "B": "inherit", "OTHER": "inherit"}, "disagreement answer has no effect")
    return {"knownCostCounterexamples": costs_checked, "eligibleAtFirstCutoff": 1, "eligibleAtSecondCutoff": 2,
            "reviewRequestedAtSecondCutoff": pending["reviews"]["required"], "treeAfterReview": choices}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("installed_selector", type=Path)
    args = p.parse_args()
    selector = args.installed_selector.resolve(strict=True)
    with TemporaryDirectory() as tmp:
        request = Path(tmp) / "request.json"
        calls = 0

        def cli(cmd, packet, expected=0):
            nonlocal calls
            request.write_text(json.dumps(packet))
            run = subprocess.run(["node", selector, cmd, request], cwd=tmp, stdin=subprocess.DEVNULL,
                                 capture_output=True, text=True, timeout=30)
            check(run.returncode == expected, str((run.returncode, run.stderr)))
            calls += 1
            return json.loads(run.stdout)

        pool = candidates()
        cases = {name: run_case(sequence(name), cli, pool) for name in FAMILIES}
        check({r["selected"] for r in cases.values()} == set(ARMS), "missing history-choice witness")
        edge_cases = special_cases(cli, pool)
        print(json.dumps({"schemaVersion": 1, "selectorSha256": sha256(selector.read_bytes()).hexdigest(),
                          "candidateTreesPerFit": len(pool), "installedAdaptLabelsCalls": calls,
                          "cases": cases, "edgeCases": edge_cases}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
