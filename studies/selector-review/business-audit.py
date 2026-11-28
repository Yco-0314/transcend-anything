"""Recompute expert votes, true loss offsets and all dispatches from archived records."""
import argparse
from collections import Counter
import importlib.util
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
OLD = HERE.parent / "selector-memory"
sys.path.insert(0, str(OLD))
import audit
import business as previous


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


expert = load("expert", OLD / "business-audit.py")
trial = load("trial", HERE / "business-trial.py")
custodian = load("custodian", HERE / "business-release.py")
read, sha, require = previous.read, previous.sha, previous.require


def walk(model, context):
    while "action" not in model:
        model = model["yes"] if context[model["feature"]] else model["no"]
    return model["action"]


def check_scores(sparse, full, hidden, wrong):
    b = sparse["failureBounds"]
    require(b["max"] - b["min"] == hidden and full["failures"] - b["min"] == wrong and
            sparse["calls"] == full["calls"] and sparse["frames"] == full["frames"],
            "Absolute loss offset or resource cost differs")


def verify(work):
    arc = trial.ARC
    forecasts = read(arc / "forecasts.json")
    results = read(arc / "results.json")
    require(results["forecastsSha256"] == sha((arc / "forecasts.json").read_bytes()), "Different sealed forecasts")
    seed_dates, seed, old_labels = previous.inputs()
    trained = [(r, old_labels[r["id"]]["queue"]) for r in seed
               if r["date"] in seed_dates[:6] and old_labels[r["id"]]["answered"]
               and old_labels[r["id"]]["answered"] < seed_dates[6]]
    data = trial.input_data("intake")
    exact = expert.expert_votes(trained, data)
    truth = {r["id"]: r["queue"] for r in trial.input_data("truth")}
    timing = {r["id"]: r["answered"] for r in trial.input_data("timing")}
    prior_ids = {r["id"] for r in seed}
    prior_titles = {r["cohortSha256"] for r in seed}
    require(len(data)==len(set(r["id"] for r in data)-prior_ids)==len(set(r["cohortSha256"] for r in data)-prior_titles),
            "Duplicated intake")
    days = sorted(forecasts["days"])
    totals = {a:Counter() for a in trial.ARMS}
    audited = {}
    for j, date in enumerate(days):
        day = forecasts["days"][date]
        dest = work / date
        exhaustive = audit.verify(dest / "full-history.json", dest / "full-report.json")
        sp, fp, hist = [read(dest / n) for n in ("sparse-report.json", "full-report.json", "sparse-history.json")]
        require(day["reports"] == {k:sha((dest / (k+"-report.json")).read_bytes()) for k in ("full","sparse")},
                "History report no longer matches seal")
        hidden, wrong = {}, {}
        for b in hist["batches"]:
            if b["id"] not in days[:j]:
                require(b["id"] in seed_dates[6:-1] and all(r["truth"] is not None for r in b["rows"]),
                        "Unreviewed seed, or time travel")
            else:
                cutoff = days[days.index(b["id"])+1]
                ids = [r["id"] for r in data if r["date"] == b["id"]
                       and timing[r["id"]] and timing[r["id"]] < cutoff]
                require(ids == [r["id"] for r in b["rows"]], "Training batch leaked or omitted mature records")
                for r in b["rows"]:
                    require(r["truth"] == (None if r["inherit"]["prediction"] == r["reset"]["prediction"] else truth[r["id"]]),
                            "Unrequested label disclosed")
            unknown = [r for r in b["rows"] if r["truth"] is None]
            hidden[b["id"]] = len(unknown)
            wrong[b["id"]] = sum(r["reset"]["prediction"] != truth[r["id"]] for r in unknown)
        for s,f in zip(sp["validation"], fp["validation"], strict=True):
            k = s["batchId"]
            require(k == f["batchId"] and s["selectedBeforeReview"]==f["selectedBeforeReview"], "Changed historical choice")
            for arm in f["scores"]:
                check_scores(s["scores"][arm], f["scores"][arm], hidden[k], wrong[k])
        order = [b["id"] for b in hist["batches"]]
        for s,f in [(sp["adaptiveTotals"],fp["adaptiveTotals"]),
                    *((sp["totals"][arm], fp["totals"][arm]) for arm in fp["totals"])]:
            check_scores(s, f, sum(hidden[k] for k in order[1:]), sum(wrong[k] for k in order[1:]))
        method = fp["selected"]
        keep = order if method=="cumulative" else order[-1:] if method=="recent" else order[:1]
        check_scores(sp["model"]["score"], fp["model"]["score"], sum(hidden[k] for k in keep), sum(wrong[k] for k in keep))
        require(sp["selected"] == method and sp["model"]["tree"] == fp["model"]["tree"], "Different learned choices")
        for r in day["rows"]:
            key = r["id"]
            titles, address, context = exact[key]
            require(titles[0] == r["title"] and address == r["address"] and context == r["context"],
                    "Independent categorical evidence differs")
            for arm in trial.ARMS:
                action = walk(day["trees"][arm], context) if arm in trial.LEARNED else (
                    "inherit" if arm=="address" or arm=="fixed" and context["strong"] else "reset")
                require(action==r["actions"][arm], "Packaged select disagrees with independent decision")
                t=totals[arm]
                prediction=titles[0] if action=="reset" else address
                t["titleCalls"]+=action=="reset"
                t["unknown"]+=truth[key] is None
                t["correct"]+=prediction==truth[key]
                t["wrong"]+=truth[key] is not None and prediction!=truth[key]
                t["strongWrong"]+=context["strong"] and truth[key] is not None and prediction!=truth[key]
                t["strongCorrect"]+=context["strong"] and prediction==truth[key]
        # Deliberately request a current (future) answer from the custodian.
        rejected=False
        try:
            custodian.release(arc,date,[day["rows"][0]["id"]])
        except ValueError:
            rejected=True
        require(rejected,"Granted future answer")
        audited[date]=dict(folds=exhaustive["checkedFolds"], totalUnknown=sum(hidden.values()),
                           totalHiddenErrors=sum(wrong.values()), chosen=method, heldOutCases=len(day["rows"]))
    for arm, counts in totals.items():
        require(all(results["arms"][arm][k] == v for k,v in counts.items()), "Changed held-out score")
    return dict(schemaVersion=1, days=audited, exhaustiveTruthTablesPerFit=exhaustive["truthTables"],
                heldOutExpertPairsChecked=len(data), heldOutDispatchesChecked=len(data)*len(trial.ARMS),
                answersMatchedInsideFailureBounds=True, futureLabelRequestsRejected=len(days),
                allNewIDsAndTitleBagsDisjointFromPreviousPanel=True)


if __name__ == "__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("work", type=Path)
    print(json.dumps(verify(p.parse_args().work),sort_keys=True,indent=2))
