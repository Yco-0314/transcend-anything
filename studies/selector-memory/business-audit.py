"""Independent expert arithmetic, release-cutoff mutation test, and per-question scoring."""
from collections import Counter, defaultdict
from fractions import Fraction
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import business as runner


def expert_votes(train, rows):
    offices, terms = defaultdict(Counter), defaultdict(Counter)
    mass, population = Counter(), Counter()
    vocab = set()
    for r,q in train:
        if r["address"]:
            offices[r["address"]][q] += 1
        terms[q].update(r["title"])
        population[q] += 1
        mass[q] += len(r["title"])
        vocab.update(r["title"])
    queues=sorted(population)
    result={}
    for r in rows:
        scores={}
        for q in queues:
            # Exact rational likelihood up to the common prior denominator.
            num=population[q]
            for w in r["title"]:
                num*=terms[q][w]+1
            scores[q]=Fraction(num, (len(vocab)+1+mass[q])**len(r["title"]))
        winner=max(queues,key=scores.get)
        votes=offices.get(r["address"],Counter())
        address=max(queues,key=(votes if votes else population).__getitem__)
        n=sum(votes.values())
        ctx={"matched":n>0,"strong":n>=3 and 3*votes[address]>=2*n and list(votes.values()).count(votes[address])==1,
             "familiarTitle":sum(w in vocab for w in r["title"])*2>=len(r["title"])}
        ties=[q for q in queues if scores[q]==scores[winner]]
        result[r["id"]]=(ties,address,ctx)
    return result


def main():
    dates,raw,truth=runner.inputs()
    arc=runner.ARC
    forecasts=runner.read(arc/"business-forecasts.json")
    metrics=runner.read(arc/"business-results.json")
    train=[(r,truth[r["id"]]["queue"]) for r in raw if r["date"] in dates[:6] and truth[r["id"]]["answered"]
           and truth[r["id"]]["answered"]<dates[6]]
    exact=expert_votes(train,[r for r in raw if r["date"] in dates[6:]])
    mutations={}
    frozen_regressions,fixed_regressions=Counter(),Counter()
    truth_source=runner.inputs
    checked=0
    tied_titles=0
    aggregate={a:Counter() for a in runner.ARMS}
    for date,rec in forecasts["days"].items():
        censored={i:(dict(r,answered=None,queue=None) if r["answered"] and r["answered"]>=date else r)
                  for i,r in truth.items()}
        mutations[date]=sum(r!=truth[i] for i,r in censored.items())
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)
            try:
                runner.inputs=lambda:(dates,raw,censored)
                runner.prepare(work)
            finally:
                runner.inputs=truth_source
            hist=work/date/"history.json"
            assert sha256(hist.read_bytes()).hexdigest()==rec["historySha256"]
            assert [r["id"] for r in runner.read(work/date/"intake.json")]==[r["id"] for r in rec["forecasts"]]
        for r in rec["forecasts"]:
            ties,address,ctx=exact[r["id"]]
            assert r["title"]==ties[0] and address==r["address"] and ctx==r["context"]
            tied_titles+=len(ties)>1
            for arm,a in r["actions"].items():
                t=aggregate[arm]
                label=truth[r["id"]]["queue"]
                value=r["title" if a=="reset" else "address"]
                t["wrong"]+=bool(label and value!=label); t["correct"]+=bool(label and value==label)
                t["unknown"]+=label is None; t["titleCalls"]+=a=="reset"
                if arm in ("frozen","fixed") and label:
                    updated=r["title" if r["actions"]["adapt"]=="reset" else "address"]
                    delta=(updated==label)-(value==label)
                    (frozen_regressions if arm=="frozen" else fixed_regressions)[str(delta)]+=1
            checked+=1
    for arm,scores in aggregate.items():
        assert all(n==metrics["arms"][arm][key] for key,n in scores.items())
    return {"schemaVersion":1,"heldoutQuestions":checked,"rationalTitleTies":tied_titles,
            "heldoutOutputsChecked":checked*len(aggregate),"subsequentLabelsMaskedByCutoff":mutations,
            "adaptMinusFrozenPerQuestion":dict(frozen_regressions),"adaptMinusFixedPerQuestion":dict(fixed_regressions)}


if __name__=="__main__":
    print(json.dumps(main(),sort_keys=True,indent=2))
