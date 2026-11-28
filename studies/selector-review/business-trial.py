"""Seal new forecasts and independently score registered parliamentary questions."""
import argparse
from collections import Counter
from pathlib import Path
import json
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ARC = HERE / "business-archive"
sys.path.insert(0, str(HERE.parent / "selector-memory"))
import business as old
from business import enc, read, require, save, sha

ARMS = ("sparse", "full", "frozen", "fixed", "reset", "recent", "address")
LEARNED = ("sparse", "full", "frozen", "recent")
ADAPTIVE = ("sparse", "full", "recent")


def input_data(name):
    raw = (ARC / (name + ".json")).read_bytes()
    require(sha(raw) == read(ARC / "acquisition.json")["fileSha256"][name], "Changed archived " + name)
    return json.loads(raw)


def categorical(row, truth):
    return {k: row[k] for k in ("context", "id", "cohortSha256")} | dict(
        reset=dict(prediction=row["title"], calls=1, frames=0),
        inherit=dict(prediction=row["address"], calls=0, frames=0), truth=truth)


def ordinary(row, keep_source=True):
    out = {k: row[k] for k in ("id", "context")}
    if keep_source:
        out["cohortSha256"] = row["cohortSha256"]
    require(row["truth"] is not None, "Unknown categorical label in full comparison")
    for name in ("reset", "inherit"):
        action = row[name]
        out[name] = dict(qualified=row["truth"] == action["prediction"], calls=action["calls"], frames=action["frames"])
    return out


def packet(batches):
    return dict(schemaVersion=1, features=old.FEATURES, batches=batches)


def full_packet(batches):
    return packet([dict(id=b["id"], rows=[ordinary(r) for r in b["rows"]]) for b in batches])


def archive_seed(new):
    dates, records, labels = old.inputs()
    train = [(r,labels[r["id"]]) for r in records if r["date"] in dates[:6] and labels[r["id"]]["queue"]
             and r["date"] <= labels[r["id"]]["answered"] < dates[6]]
    previous = old.project(train, [r for r in records if r["date"] in dates[6:-1]])
    seed = []
    for i, date in enumerate(dates[6:-1], 6):
        rows = []
        for r in previous:
            q = labels[r["id"]]
            if r["date"] == date and q["queue"] and date <= q["answered"] < dates[i+1]:
                rows.append(categorical(r, q["queue"]))
        if rows:
            seed.append(dict(id=date, rows=rows))
    start = read(old.ARC / "business-forecasts.json")["days"][dates[-1]]
    require(sha(enc(full_packet(seed))) == start["historySha256"], "Starting history differs from previous deployment")
    return seed, old.project(train, new), len(train), start


def run_cli(selector, command, path, *rest):
    p = subprocess.run(["node", selector, command, path, *rest], stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=45)
    if p.returncode not in ((0, 1) if command == "adapt-labels" else (0,)):
        raise ValueError(p.stderr.decode())
    report = json.loads(p.stdout)
    if command == "adapt-labels":
        require((p.returncode,report["status"]) in ((0,"ready"),(1,"needs-review")), "Wrong review exit status")
    return report


def release(date, ids):
    result = subprocess.check_output([sys.executable, "-B", HERE / "business-release.py", date],
                                     input=enc(ids), timeout=12)
    labels = json.loads(result)
    require(set(labels) == set(ids), "Custodian returned different review IDs")
    return labels


def forecast(selector, work):
    work.mkdir(exist_ok=False)
    acq = read(ARC / "acquisition.json")
    dates = [r["date"] for r in acq["receipts"][6:]]
    require(len(dates) == 4, "Expected registered date inventory")
    raw = input_data("intake")
    times = {r["id"]: r["answered"] for r in input_data("timing")}
    seed, projections, ntrain, initial = archive_seed(raw)
    groups = {d: [r for r in projections if r["date"] == d] for d in dates}
    sparse, full = list(seed), list(seed)
    days = {}
    for i, date in enumerate(dates):
        dest = work / date
        dest.mkdir()
        def infer(file, command, value):
            path = dest / (file + ".json")
            save(path, value)
            return run_cli(selector, command, path)
        eligible, required = [], []
        requested_status = None
        if i:
            prev = dates[i - 1]
            eligible = [r for r in groups[prev] if times[r["id"]] and prev <= times[r["id"]] < date]
            if eligible:
                masked = dict(id=prev, rows=[categorical(r, None) for r in eligible])
                request = infer("request-history", "adapt-labels", packet([*sparse, masked]))
                required = request["reviews"]["required"]
                requested_status = request["status"]
                require(required == [r["id"] for r in eligible if r["title"] != r["address"]],
                        "Review request does not match fresh disagreements")
                known = release(date, required)
                sparse.append(dict(id=prev, rows=[categorical(r, known.get(r["id"])) for r in eligible]))
        sp = infer("sparse-history", "adapt-labels", packet(sparse))
        require(sp["status"] == "ready", "Selective acquisition failed to release a ready model")
        save(dest / "sparse-report.json", sp)
        if eligible:
            all_labels = release(date, [r["id"] for r in eligible])
            full.append(dict(id=dates[i-1], rows=[categorical(r,all_labels[r["id"]]) for r in eligible]))
        fp = infer("full-history", "adapt", full_packet(full))
        save(dest / "full-report.json", fp)
        if i == 0:
            require(fp["model"]["tree"] == initial["models"]["adapt"] and fp["selected"] == initial["selected"],
                    "Different initial deployed router")
            frozen = fp["model"]
        recent = infer("recent-training", "fit", dict(schemaVersion=1, features=old.FEATURES,
                       rows=[ordinary(r, False) for r in full[-1]["rows"]]))
        models = dict(sparse=sp["model"], full=fp["model"], frozen=frozen, recent=recent)
        actions = {}
        contexts = {tuple(r["context"][k] for k in old.FEATURES) for r in groups[date]}
        for arm, model in models.items():
            path = dest / (arm + "-model.json")
            save(path, model)
            for ctx in sorted(contexts):
                query = dest / "context.json"
                query.write_bytes(enc(dict(zip(old.FEATURES, ctx, strict=True))))
                chosen = run_cli(selector, "select", path, query)
                require(chosen["modelSha256"] == model["modelSha256"], "Different decision source")
                actions[(arm,ctx)] = chosen["action"]
        rows = []
        for row in groups[date]:
            ctx = tuple(row["context"][k] for k in old.FEATURES)
            dispatch = {arm: actions[(arm,ctx)] for arm in LEARNED}
            dispatch.update(fixed="inherit" if row["context"]["strong"] else "reset", reset="reset", address="inherit")
            rows.append({**row, "actions": dispatch})
        days[date] = dict(rows=rows, eligibleNewReviews=[r["id"] for r in eligible],
            sparseRequested=required, requestStatus=requested_status,
            selected=dict(sparse=sp["selected"], full=fp["selected"]),
            trees={a: m["tree"] for a,m in models.items()}, distinctSelectCalls=len(actions),
            reports={a:sha(enc(r)) for a,r in (("sparse",sp),("full",fp))},
            unknownAgreements=sp["reviews"]["unreviewedAgreements"])
    return dict(schemaVersion=1, selectorSha256=sha(selector.read_bytes()), expertTrainingLabels=ntrain,
                startingReviewed=sum(len(b["rows"]) for b in seed), seedDigest=sha(enc(full_packet(seed))), days=days)


def score(forecasts):
    labels = {r["id"]:r for r in input_data("truth")}
    days = forecasts["days"]
    rows = [r for d in sorted(days) for r in days[d]["rows"]]
    require([r["id"] for r in rows] == [r["id"] for r in input_data("intake")], "Incomplete population")
    by_date = {d:{a:old.totals(day["rows"], labels, a) for a in ARMS} for d, day in days.items()}
    arms = {a: old.totals(rows, labels, a) for a in ARMS}
    full = sum(len(day["eligibleNewReviews"]) for day in days.values())
    sparse = sum(len(day["sparseRequested"]) for day in days.values())
    last = max(days)
    scout = len(rows) - len(days[last]["rows"])
    for a in ARMS:
        final_title = by_date[last][a]["titleCalls"]
        arms[a].update(departmentLabelsForOnlineUpdate=(sparse if a == "sparse" else full) if a in ADAPTIVE else 0,
                       onlineTitleCalls=scout + final_title if a in ADAPTIVE else arms[a]["titleCalls"],
                       onlineAddressCalls=scout + by_date[last][a]["registered"] - final_title
                       if a in ADAPTIVE else len(rows) - arms[a]["titleCalls"])
    parity = dict(selected=all(d["selected"]["sparse"] == d["selected"]["full"] for d in days.values()),
                  trees=all(d["trees"]["sparse"] == d["trees"]["full"] for d in days.values()),
                  actionDifferences=sum(r["actions"]["sparse"] != r["actions"]["full"] for r in rows))
    served=all(days[d]["rows"] for d in days)
    acquisition_ok=(served and parity["selected"] and parity["trees"] and parity["actionDifferences"] == 0 and
                    full > sparse and arms["full"]["strongWrong"] == arms["sparse"]["strongWrong"])
    def beats(a):
        candidate, incumbent=arms["sparse"], arms[a]
        deltas=[candidate["correct"]-incumbent["correct"],
                *(incumbent[k]-candidate[k] for k in ("strongWrong","onlineTitleCalls","departmentLabelsForOnlineUpdate"))]
        return min(deltas) >= 0 and max(deltas)>0
    def mistakes(pop):
        same=[r for r in pop if r["title"] == r["address"]]
        known=[r for r in same if labels[r["id"]]["queue"] is not None]
        return dict(rows=len(same), known=len(known), bothWrong=sum(r["title"] != labels[r["id"]]["queue"] for r in known))
    eligible={i for day in days.values() for i in day["eligibleNewReviews"]}
    return dict(schemaVersion=1, forecastsSha256=sha(enc(forecasts)), truthSha256=sha((ARC/"truth.json").read_bytes()),
                registered=len(rows), answersInspectedByIndependentScorer=arms["full"]["correct"]+arms["full"]["wrong"],
                acquiredCounterfactualExpertCalls=dict(title=len(rows),address=len(rows)),
                allFreshAgreements=mistakes(rows), eligibleFeedbackAgreements=mistakes([r for r in rows if r["id"] in eligible]),
                byDate=by_date, arms=arms, fullFreshReviewLabels=full, sparseFreshReviewLabels=sparse, parity=parity,
                sparseAcquisitionGate=acquisition_ok, defaultDeploymentGate=acquisition_ok and beats("frozen") and beats("fixed"))


if __name__ == "__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("phase", choices=("seal","score","replay"))
    p.add_argument("selector", type=Path)
    p.add_argument("work", type=Path)
    args=p.parse_args()
    fp, rp=ARC/"forecasts.json", ARC/"results.json"
    if args.phase != "score":
        forecasts=forecast(args.selector.resolve(), args.work)
        if args.phase == "seal":
            save(fp, forecasts)
        else:
            require(enc(forecasts)==fp.read_bytes(), "Forecast replay differs")
    if args.phase != "seal":
        results=score(read(fp))
        if args.phase == "score":
            save(rp,results)
        else:
            require(enc(results)==rp.read_bytes(), "Score replay differs")
        print({k:results[k] for k in ("registered","fullFreshReviewLabels","sparseFreshReviewLabels",
                                      "sparseAcquisitionGate","defaultDeploymentGate")})
