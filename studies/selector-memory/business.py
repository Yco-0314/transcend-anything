"""Chronological policy forecasts and held-out scoring on anonymized parliamentary intake."""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from math import prod
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ARC = HERE / "business-archive"
FEATURES = ["matched", "strong", "familiarTitle"]
LEARNED = ("adapt", "frozen", "cumulative", "recent", "reset")
ARMS = (*LEARNED, "fixed", "address", "title")


def read(path):
    return json.loads(path.read_bytes())


def enc(x):
    return (json.dumps(x, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def sha(raw):
    return sha256(raw).hexdigest()


def save(path, value):
    with path.open("xb") as out:
        out.write(enc(value))


def require(ok, message):
    if not ok:
        raise ValueError(message)


def inputs():
    a = read(ARC / "business-acquisition.json")
    records, labels = [read(ARC / name) for name in ("business-intake.json", "business-truth.json")]
    require(sha(enc(records)) == a["intakeSha256"] and sha(enc(labels)) == a["truthSha256"], "Source changed")
    ids = [r["id"] for r in records]
    require(ids == [r["id"] for r in labels] and len(set(ids)) == len(ids) ==
            len({r["cohortSha256"] for r in records}), "Unaligned or duplicated sources")
    return [d["date"] for d in a["dates"]], records, {r["id"]:r for r in labels}


def project(train, cases):
    """The title router gets the title only. The address router gets the addressee only."""
    offices = defaultdict(Counter)
    docs, totals, vocab = Counter(), Counter(), set()
    counts = defaultdict(Counter)
    for row, label in train:
        q = label["queue"]
        docs[q] += 1
        if row["address"]:
            offices[row["address"]][q] += 1
        counts[q].update(row["title"])
        totals[q] += len(row["title"])
        vocab.update(row["title"])
    require(bool(docs), "No mature expert-training records")
    queues = sorted(docs)
    fallback = max(queues, key=docs.get)
    forecasts = []
    for row in cases:
        terms = row["title"]
        # The common number of training documents cancels. Cross products preserve exact ties.
        title = queues[0]
        best_num, best_den = 0, 1
        for q in queues:
            num = docs[q] * prod(counts[q][w]+1 for w in terms)
            den = (totals[q]+len(vocab)+1)**len(terms)
            if num*best_den > best_num*den:
                title, best_num, best_den = q, num, den
        votes = offices.get(row["address"], {})
        n = sum(votes.values())
        address = max(sorted(votes), key=votes.get) if n else fallback
        strong = bool(n >= 3 and 3*votes[address] >= 2*n and sum(v==votes[address] for v in votes.values()) == 1)
        forecasts.append({"id":row["id"], "date":row["date"], "cohortSha256":row["cohortSha256"],
                          "context":{"matched":bool(n),"strong":strong,"familiarTitle":2*sum(t in vocab for t in terms)>=len(terms)},
                          "title":title,"address":address})
    return forecasts


def prepare(work):
    """Only the broker reads all official answer dates. Each forecast reads one permitted prefix."""
    dates, records, labels = inputs()
    train = [(r,labels[r["id"]]) for r in records if r["date"] in dates[:6] and labels[r["id"]]["queue"]
             and r["date"] <= labels[r["id"]]["answered"] < dates[6]]
    projected = project(train, [r for r in records if r["date"] in dates[6:]])
    bydate = {date:[r for r in projected if r["date"]==date] for date in dates[6:]}
    history, spent, late = [], 0, 0
    for i,date in enumerate(dates[6:],start=6):
        group = bydate[date]
        if i>=10:
            folder=work/date
            folder.mkdir()
            save(folder/"history.json",{"schemaVersion":1,"features":FEATURES,"batches":history})
            save(folder/"intake.json",group)
        if i==len(dates)-1:
            continue
        rows=[]
        for row in group:
            ref=labels[row["id"]]
            if ref["queue"] and date<=ref["answered"]<dates[i+1]:
                rows.append({k:row[k] for k in ("id","context","cohortSha256")} |
                            {"reset":{"qualified":ref["queue"]==row["title"],"calls":1,"frames":0},
                             "inherit":{"qualified":ref["queue"]==row["address"],"calls":0,"frames":0}})
            else:
                late += 1
        spent+=len(rows)
        if rows:
            history.append({"id":date,"rows":rows})
    return {"expertTraining":len(train), "historicalPairsAcquired":spent, "missedNextBatchCutoff":late,
            "projectedTitleCalls":len(projected), "registeredDates":dates,"countsByDate":{d:len(r) for d,r in bydate.items()}}


def cli(program, *args):
    return json.loads(subprocess.check_output(["node",program,*args],stdin=subprocess.DEVNULL,timeout=45))


def day(program, folder):
    history, intake = read(folder/"history.json"),read(folder/"intake.json")
    batches=history["batches"]
    require(len(batches)>=2, "Insufficient dated history to compare")
    adapted=cli(program,"adapt",folder/"history.json")
    save(folder/"adapt.json",adapted)
    models={"adapt":adapted["model"]}
    for arm, vector in [("frozen",batches[:1]),("recent",batches[-1:]),("cumulative",batches),("reset",[])]:
        rows=[{k:v for k,v in row.items() if k!="cohortSha256"} for b in vector for row in b["rows"]]
        p=folder/(arm+"-training.json")
        save(p,{"schemaVersion":1,"features":FEATURES,"rows":rows})
        models[arm]=cli(program,"fit",p)
    require(models["adapt"]["tree"]==models[adapted["selected"]]["tree"],"Adapt branch disagrees with standalone fit")
    expected_contexts={tuple(r["context"][key] for key in FEATURES) for r in intake}
    decisions={}
    for arm, model in models.items():
        path=folder/(arm+"-model.json")
        save(path,model)
        for ctx in expected_contexts:
            query=folder/"context.json"
            query.write_bytes(enc(dict(zip(FEATURES,ctx))))
            selected=cli(program,"select",path,query)
            require(selected["modelSha256"]==model["modelSha256"],"Selected policy differs")
            decisions[(arm,*ctx)]=selected["action"]
    preds=[]
    for r in intake:
        ctx=tuple(r["context"][key] for key in FEATURES)
        action={arm:decisions[(arm,*ctx)] for arm in LEARNED}
        action.update(fixed="inherit" if r["context"]["strong"] else "reset",address="inherit",title="reset")
        preds.append({"id":r["id"],"context":r["context"],"address":r["address"],"title":r["title"],"actions":action})
    return {"historySha256":sha((folder/"history.json").read_bytes()),"adaptSha256":sha((folder/"adapt.json").read_bytes()),
            "selected":adapted["selected"],"totals":adapted["totals"], "models":{k:v["tree"] for k,v in models.items()},
            "batchCases":{b["id"]:len(b["rows"]) for b in batches},"fits":5,"selectCalls":len(decisions),"forecasts":preds}


def forecast(selector, work):
    work.mkdir(exist_ok=False)
    preparation=prepare(work)
    dates=preparation["registeredDates"][10:]
    return {"schemaVersion":1,"selectorSha256":sha(selector.read_bytes()),"preparation":preparation,
            "days":{date:day(selector,work/date) for date in dates}}


def totals(rows, labels, arm):
    t=dict(registered=len(rows),answered=len(rows),abstained=0,correct=0,wrong=0,unknown=0,titleCalls=0,strongCorrect=0,strongWrong=0)
    for row in rows:
        q=labels[row["id"]]["queue"]
        a=row["actions"][arm]
        t["titleCalls"]+=a=="reset"
        if q is None:
            t["unknown"]+=1
            continue
        ok=row["title" if a=="reset" else "address"]==q
        t["correct" if ok else "wrong"]+=1
        if row["context"]["strong"]:
            t["strongCorrect" if ok else "strongWrong"]+=1
    return t


def score(forecasts):
    dates,records,labels=inputs()
    days=forecasts["days"]
    ordered=[r for d in dates[10:] for r in days[d]["forecasts"]]
    require([r["id"] for r in ordered]==[r["id"] for r in records if r["date"] in dates[10:]],"Incomplete forecast")
    arms={a:totals(ordered,labels,a) for a in ARMS}
    def beats(other):
        a,b=arms["adapt"],arms[other]
        return a["correct"]>=b["correct"] and a["titleCalls"]<=b["titleCalls"] and (a["correct"]>b["correct"] or a["titleCalls"]<b["titleCalls"]) and a["strongWrong"]<=b["strongWrong"]
    return {"forecastsSha256":sha(enc(forecasts)),"truthSha256":sha((ARC/"business-truth.json").read_bytes()),
            "arms":arms,"byDate":{d:{a:totals(rows["forecasts"],labels,a) for a in ARMS} for d,rows in days.items()},
            "selected":{d:r["selected"] for d,r in days.items()},"beatsFrozen":beats("frozen"),
            "adopt":beats("frozen") and beats("fixed")}


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("phase",choices=["forecast","score","replay"])
    p.add_argument("selector",type=Path);p.add_argument("scratch",type=Path);args=p.parse_args()
    fp,rp=ARC/"business-forecasts.json",ARC/"business-results.json"
    if args.phase!="score":
        f=forecast(args.selector.resolve(),args.scratch)
        if args.phase=="forecast":
            save(fp,f)
        else:
            require(enc(f)==fp.read_bytes(),"Forecast replay differs")
    if args.phase!="forecast":
        result=score(read(fp))
        if args.phase=="score":
            save(rp,result)
        else:
            require(enc(result)==rp.read_bytes(),"Score replay differs")
        print(json.dumps(result["arms"]))
