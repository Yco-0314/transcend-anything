"""Acquire registered pages, align the frozen experts' anonymous vocabularies, and split observations."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import importlib.util
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
PREVIOUS = HERE.parent / "selector-memory"
sys.path.insert(0, str(PREVIOUS))
import business as old
spec = importlib.util.spec_from_file_location("old_acquire", PREVIOUS / "business-acquire.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)
FRESH = ["2026-01-13", "2026-02-10", "2026-03-10", "2026-04-21"]


def terms(row):
    return re.findall(r"[a-z]+", (row.get("heading") or "").lower())


def office(row):
    match = re.match(r"\s*to ask\s+([^,\n]{1,160}),", (row.get("questionText") or "").lower())
    return " ".join(re.findall(r"[a-z]+", match.group(1))) if match else ""


def align(mapping, token, code):
    old.require(mapping.setdefault(token, code) == code, "Historical vocabulary changed")


def main(archive):
    archive.mkdir(exist_ok=False)
    dates, prior, _ = old.inputs()
    ids = {r["id"] for r in prior}
    bags = {r["cohortSha256"] for r in prior}
    seed = {r["id"]: r for r in prior if r["date"] in dates[:6]}
    mapped, vocab, offices = set(), {}, {}
    receipts, cases, timing, labels = [], [], [], []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for receipt, rows in pool.map(api.page, dates[:6] + FRESH):
            date = receipt["date"]
            counts = Counter()
            for row in sorted(rows, key=lambda r: r["id"]):
                key = str(row["id"])
                words = terms(row)
                bag = old.sha(old.enc(sorted(words)))
                name = office(row)
                if date in dates[:6]:
                    if key in seed:
                        original = seed[key]
                        old.require(original["date"] == date and original["cohortSha256"] == bag, "Changed seed title")
                        for word, code in zip(words, original["title"], strict=True):
                            align(vocab, word, code)
                        old.require(bool(name) == bool(original["address"]), "Changed seed address")
                        if name:
                            align(offices, name, original["address"])
                        mapped.add(key)
                    continue
                if row.get("isWithdrawn"):
                    counts["withdrawn"] += 1
                    continue
                if not words:
                    counts["emptyTitle"] += 1
                    continue
                if key in ids or bag in bags:
                    counts["duplicate"] += 1
                    continue
                ids.add(key)
                bags.add(bag)
                # Seed codes start at one. The experts see only counts learned from their original vocabulary.
                cases.append(dict(id=key, date=date, title=[vocab.get(w, 0) for w in words],
                                  address=offices.get(name, 0), cohortSha256=bag))
                when = (row.get("dateAnswered") or "")[:10]
                queue = row.get("answeringBodyId")
                valid = isinstance(queue, int) and date <= when <= "2026-05-31"
                timing.append(dict(id=key, answered=when if valid else None))
                labels.append(dict(id=key, queue=f"body-{queue}" if valid else None))
                counts["retained"] += 1
            receipt["counts"] = dict(counts)
            receipts.append(receipt)
            if date == dates[5]:
                old.require(mapped == set(seed), "Current pages cannot reproduce old vocabulary")
                for d in (vocab, offices):
                    old.require(len(set(d.values())) == len(d), "Historical code collision")
    outputs = {"intake": cases, "timing": timing, "truth": labels}
    for key, value in outputs.items():
        old.save(archive / (key + ".json"), value)
    old.save(archive / "acquisition.json", dict(
        schemaVersion=1, protocolSha256=old.sha((HERE / "business-protocol.md").read_bytes()),
        retrievedUtc=datetime.now(timezone.utc).isoformat(), seedRowsMapped=len(mapped),
        oldWordsMapped=len(vocab), oldOfficesMapped=len(offices), receipts=receipts,
        fileSha256={k: old.sha(old.enc(v)) for k,v in outputs.items()},
        source="UK Parliament Written Questions API", license="Open Parliament Licence v3.0"))
    print([(r["date"], r["counts"]) for r in receipts if r["date"] in FRESH])


if __name__ == "__main__":
    main(Path(sys.argv[1]))
