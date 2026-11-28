"""Replay the two PCM batches and six parliamentary routing dates from an installed TA package."""
import argparse
import base64
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import tempfile

import audit
import business

HERE = Path(__file__).resolve().parent
read = business.read
require = business.require
encode = business.enc


def digest(data):
    return sha256(data).hexdigest()


def filedigest(path):
    return digest(path.read_bytes())


def compare_payload(actual, sealed, identity):
    require(actual.keys() == sealed.keys(), "Changed receipt shape")
    require({k: v for k, v in actual.items() if k != identity}
            == {k: v for k, v in sealed.items() if k != identity}, "Replayed content differs")


def business_replay(selector, out):
    forecasts = business.forecast(selector, out)
    original = read(business.ARC / "business-forecasts.json")
    compare_payload(forecasts, original, "selectorSha256")
    scores = business.score(forecasts)
    saved = read(business.ARC / "business-results.json")
    require(saved["forecastsSha256"] == filedigest(business.ARC / "business-forecasts.json"), "Broken forecast binding")
    compare_payload(scores, saved, "forecastsSha256")
    for date in forecasts["days"]:
        audit.verify(out / date / "history.json", out / date / "adapt.json")
    for script in ("business-audit", "business-first-day"):
        now = subprocess.check_output([sys.executable, "-B", HERE / (script + ".py")], stdin=subprocess.DEVNULL)
        require(now == (business.ARC / (script + ".json")).read_bytes(), "Independent business calculation differs")
    return {"dates": len(forecasts["days"]), "originalSelectorSha256": original["selectorSha256"],
            "result": scores["arms"]["adapt"], "adopt": scores["adopt"]}


def command(selector, cmd, *paths):
    return json.loads(subprocess.check_output(["node", selector, cmd, *paths], stdin=subprocess.DEVNULL, timeout=45))


def context(f, refuted):
    samples, width = f["samples"], f["width"]
    hot = [i for i, n in enumerate(samples) if n >= 65535 * (1 << (width - 17))]
    return {"nearRail": bool(hot), "refutedFit": (f["route"], width) in refuted, "width32": width == 32,
            **{f"tail{n}": any(i >= len(samples) - len(samples) % n for i in hot) for n in (8, 16, 32)}}


def models_for(selector, out, history, seal, first_model):
    path = out / "history.json"
    path.write_bytes(encode(history))
    adapted = command(selector, "adapt", path)
    require(adapted == seal["adapt"] and filedigest(path) == seal["historySha256"], "Different training history or model")
    result_file = out / "adapt.json"
    result_file.write_bytes(encode(adapted))
    audit.verify(path, result_file)
    batches = history["batches"]
    models = {"adaptive": adapted["model"], "freezeAdaptive": first_model or adapted["model"]}
    for name, rows in {"frozen": batches[0]["rows"], "recent": batches[-1]["rows"], "reset": [],
                       "cumulative": [r for b in batches for r in b["rows"]]}.items():
        path = out / (name + "-train.json")
        path.write_bytes(encode({"schemaVersion": 1, "features": history["features"],
                                 "rows": [{k: v for k, v in row.items() if k != "cohortSha256"} for row in rows]}))
        models[name] = command(selector, "fit", path)
    require(models == seal["models"], "Different fitted controls")
    for name, model in models.items():
        (out / (name + ".json")).write_bytes(encode(model))
    return models


def pcm_stage(selector, folder, stage, history, first_model, fits, refuted):
    seal_path = HERE / f"pcm-{stage}-seal.json"
    answers_path = HERE / f"pcm-{stage}-answers.json"
    seal, answers, recorded = read(seal_path), read(answers_path), read(HERE / f"pcm-{stage}-result.json")
    require(filedigest(seal_path) == recorded["sealSha256"] and filedigest(answers_path) == recorded["answersSha256"]
            and filedigest(HERE / "pcm-protocol.md") == seal["protocolSha256"], "Different sealed stage inputs")
    files = seal["files"]
    require(len(files) == len(answers) == 24 and set(answers) == set(recorded["perFile"]) == {f["id"] for f in files},
            "Wrong file coverage")
    models = models_for(selector, folder, history, seal, first_model)
    cache, updates, stats = {}, [], {}
    src, dst = folder / "source.pcm", folder / "result.pcm"
    for f in files:
        route, width, samples = f["route"], f["width"], f["samples"]
        raw = b"".join(n.to_bytes(width // 8, "little", signed=True) for n in samples)
        answer = answers[f["id"]]
        require(answer["inputSha256"] == digest(raw) == f["inputSha256"], "Different input bytes")
        src.write_bytes(raw)
        fit = folder / "fit.json"
        fit.write_bytes(encode(fits[f["case"]]))
        dst.unlink(missing_ok=True)
        subprocess.run(["node", selector.with_name("pcm-stream.mjs"), "apply", str(width), fit, src, dst],
                       check=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=45)
        measured = base64.b64decode(answer["s16le"], validate=True)
        fitted = dst.read_bytes()
        require(len(fitted) == len(measured) == len(samples) * 2 and digest(measured) == answer["sha256"]
                and digest(fitted) == f["fitOutputSha256"], "Different PCM output")
        ok = fitted == measured
        ctx = context(f, refuted)
        require(ctx == f["context"], "Different decision features")
        query = folder / "context.json"
        query.write_bytes(encode(ctx))
        decisions = {}
        for arm, model in models.items():
            key = (model["modelSha256"], tuple(sorted(ctx.items())))
            if key not in cache:
                selection = command(selector, "select", folder / (arm + ".json"), query)
                require(selection["modelSha256"] == key[0], "Different selected model")
                cache[key] = selection["action"]
            decisions[arm] = cache[key]
        for name, refer in {"alwaysFit": False, "alwaysOriginal": True, "fitLevel": ctx["refutedFit"],
                            "fixedTail": ctx["refutedFit"] and ctx["tail8"]}.items():
            decisions[name] = "reset" if refer else "inherit"
        require(decisions == f["actions"], "Different referral")
        traced = {}
        for arm, decision in decisions.items():
            original = decision == "reset"
            qualified = original or ok
            traced[arm] = "exact" if qualified else "wrong"
            item = stats.setdefault(arm, Counter(dict(exact=0, wrong=0, unknown=0, calls=0, frames=0, protectedExact=0)))
            item[traced[arm]] += 1
            item["calls"] += original
            item["frames"] += len(samples) if original else 0
            item["protectedExact"] += qualified and route == "ffmpeg-native"
        require(recorded["perFile"][f["id"]] == {"fitExact": ok, "decisions": traced}, "Different file score")
        updates.append({"id": f"{route}/{width}/{digest(raw)}", "context": ctx,
                        "cohortSha256": digest(encode([route, width, digest(raw)])),
                        "reset": {"qualified": True, "calls": 1, "frames": len(samples)},
                        "inherit": {"qualified": ok, "calls": 0, "frames": 0}})
    require(stats == recorded["scores"] and len(files) == recorded["physicalCalls"]
            and sum(len(f["samples"]) for f in files) == recorded["physicalFrames"], "Different whole-stage score")
    return updates, models["adaptive"], recorded


def pcm_replay(selector, out):
    history = read(HERE / "pcm-seed-history.json")
    bad = [r["id"].split("/") for r in history["batches"][0]["rows"] if not r["inherit"]["qualified"]]
    refuted = {(route, int(width)) for route, width, _ in bad}
    first_model, results = None, []
    for stage in "AB":
        folder = out / stage
        folder.mkdir()
        updates, fitted, scored = pcm_stage(selector, folder, stage, history, first_model, read(HERE / "pcm-fits.json"), refuted)
        if stage == "A":
            first_model = fitted
            history["batches"].append({"id": "stage-A", "rows": updates})
        results.append(scored)
    a, b = results
    saved = read(HERE / "pcm-summary.json")
    totals_by_arm, paid_by_arm = {}, {}
    for arm in a["scores"]:
        totals = {k: v + b["scores"][arm][k] for k, v in a["scores"][arm].items()}
        require(totals == saved["totals"][arm], "Different total")
        acquiring = arm in ("adaptive", "cumulative", "recent")
        paid = {k: (a[m] if acquiring else a["scores"][arm][k]) + b["scores"][arm][k]
                for k, m in [("calls", "physicalCalls"), ("frames", "physicalFrames")]}
        require(paid == saved["costWithAFullyReviewedForUpdatingArms"][arm], "Different acquisition cost")
        totals_by_arm[arm], paid_by_arm[arm] = totals, paid
    require(saved["physicalCalls"] == sum(r["physicalCalls"] for r in results)
            and saved["physicalFrames"] == sum(r["physicalFrames"] for r in results), "Different physical sample")
    b_files = read(HERE / "pcm-B-seal.json")["files"]
    changed = [f["id"] for f in b_files if f["actions"]["adaptive"] != f["actions"]["freezeAdaptive"]]
    safe = totals_by_arm["adaptive"]["exact"] == 48 and totals_by_arm["adaptive"]["protectedExact"] == 16
    def cheaper_than(arm):
        l, r = paid_by_arm["adaptive"], paid_by_arm[arm]
        return l["calls"] < r["calls"] and l["frames"] <= r["frames"]
    beats_fixed = safe and all(totals_by_arm[arm]["exact"] == 48 and cheaper_than(arm)
                               for arm in ("frozen", "fixedTail"))
    beats_initial = (safe and bool(changed) and cheaper_than("freezeAdaptive")
                     and all(b["scores"][arm]["exact"] == 24 for arm in ("adaptive", "freezeAdaptive")))
    require(saved["BChangedRelativeToFrozenAdaptive"] == changed and saved["allExactAndProtected"] == safe
            and saved["stages"] == [a["sealSha256"], b["sealSha256"]]
            and saved["beatsAlwaysRetainInAtLeastOneStage"] == (safe and any(r["scores"]["adaptive"]["calls"]
                                                               < r["scores"]["cumulative"]["calls"] for r in results))
            and saved["beatsSeedAndStrongFixedAtNetCost"] == beats_fixed and saved["AFeedbackPaysForItselfOnB"] == beats_initial
            and saved["promote"] == (beats_fixed and beats_initial), "Different adoption decision")
    return {"adopt": saved["promote"], "files": saved["physicalCalls"], "frames": saved["physicalFrames"], "result": saved["totals"]["adaptive"],
            "withReview": saved["costWithAFullyReviewedForUpdatingArms"]["adaptive"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installed_selector", type=Path)
    selector = parser.parse_args().installed_selector.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="ta-history-replay-") as temporary:
        out = Path(temporary)
        result = {"selectorSha256": filedigest(selector), "audio": pcm_replay(selector, out),
                  "business": business_replay(selector, out / "business")}
        print(json.dumps(result, sort_keys=True, indent=2))
