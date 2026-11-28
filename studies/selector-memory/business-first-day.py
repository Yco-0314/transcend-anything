"""Post-hoc attribution: replay alternative freeze boundaries from sealed decisions."""
from hashlib import sha256
import json
from pathlib import Path

ARC = Path(__file__).resolve().parent / "business-archive"


def action(tree, context):
    while "feature" in tree:
        tree = tree["yes" if context[tree["feature"]] else "no"]
    if tree["action"] not in {"inherit", "reset"}:
        raise ValueError("Unknown expert choice")
    return tree["action"]


def diagnostic():
    names = ("business-forecasts.json", "business-truth.json", "business-results.json")
    raw = [(ARC / name).read_bytes() for name in names]
    forecasts, labels, recorded = [json.loads(data) for data in raw]
    hashes = {name: sha256(data).hexdigest() for name, data in zip(names, raw)}
    if list(hashes.values())[:2] != [recorded["forecastsSha256"], recorded["truthSha256"]]:
        raise ValueError("Sealed inputs differ")
    references = {r["id"]:r["queue"] for r in labels}
    days = forecasts["days"]
    first = min(days)
    initial_strategy = days[first]["selected"]
    initial_model = days[first]["models"]["adapt"]
    alternatives = {"firstDecisionTree":initial_model, "firstHistoryChoice":None}
    comparisons = {}
    for name, fixed_tree in alternatives.items():
        counts = dict(registered=0, known=0, unknown=0, adaptCorrect=0, controlCorrect=0,
                      adaptTitleCalls=0, controlTitleCalls=0, knownCorrectedByAdapt=0, knownRegressedByAdapt=0,
                      unknownDifferentDepartment=0, unknownSameDepartment=0)
        for date in sorted(days):
            day = days[date]
            control = fixed_tree or day["models"][initial_strategy]
            for row in day["forecasts"]:
                a = action(day["models"]["adapt"], row["context"])
                b = action(control, row["context"])
                if a!=row["actions"]["adapt"] or (fixed_tree is None and b!=row["actions"][initial_strategy]):
                    raise ValueError("Tree traversal contradicts a sealed choice")
                q_a, q_b = [row["title" if choice=="reset" else "address"] for choice in (a,b)]
                correct = references[row["id"]]
                counts["registered"] += 1
                counts["adaptTitleCalls"] += a=="reset"
                counts["controlTitleCalls"] += b=="reset"
                if correct is None:
                    counts["unknown"] += 1
                    counts["unknownDifferentDepartment" if q_a!=q_b else "unknownSameDepartment"] += 1
                    continue
                counts["known"] += 1
                counts["adaptCorrect"] += q_a==correct
                counts["controlCorrect"] += q_b==correct
                counts["knownCorrectedByAdapt"] += q_a==correct and q_b!=correct
                counts["knownRegressedByAdapt"] += q_b==correct and q_a!=correct
        delta = counts["adaptCorrect"]-counts["controlCorrect"]
        unresolved = counts["unknownDifferentDepartment"]
        if delta!=counts["knownCorrectedByAdapt"]-counts["knownRegressedByAdapt"]:
            raise ValueError("Paired score differs from totals")
        expected=recorded["arms"]["adapt"]
        if (counts["adaptCorrect"],counts["adaptTitleCalls"],counts["unknown"])!=(expected["correct"],expected["titleCalls"],expected["unknown"]):
            raise ValueError("Adaptive totals differ from primary result")
        comparisons[name]={**counts,"knownNetCorrect":delta,"netCorrectBoundsAll":[delta-unresolved,delta+unresolved]}
    return {"schemaVersion":1,"analysis":"post hoc","sourcesSha256":hashes,"firstDate":first,
            "firstHistoryChoice":initial_strategy,"firstDecisionTree":initial_model,"comparisons":comparisons}


if __name__=="__main__":
    print(json.dumps(diagnostic(),indent=2,sort_keys=True))
