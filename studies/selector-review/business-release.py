"""Answer custodian: release only requested IDs eligible for this training date."""
from pathlib import Path
import json
import sys

ARC = Path(__file__).resolve().parent / "business-archive"


def release(directory, origin, requested):
    acquisition = json.loads((directory / "acquisition.json").read_bytes())
    dates = [r["date"] for r in acquisition["receipts"][6:]]
    index = dates.index(origin)
    if not index:
        raise ValueError("First date cannot consume fresh labels")
    prior = dates[index - 1]
    rows, timing, truth = [json.loads((directory / (name + ".json")).read_bytes())
                           for name in ("intake", "timing", "truth")]
    eligible = {row["id"]: q["queue"] for row, t, q in zip(rows, timing, truth, strict=True)
                if row["id"] == t["id"] == q["id"] and row["date"] == prior
                and t["answered"] and prior <= t["answered"] < origin and q["queue"] is not None}
    if len(set(requested)) != len(requested) or any(key not in eligible for key in requested):
        raise ValueError("Unrequested date, repeated row or immature answer")
    return {key: eligible[key] for key in requested}


if __name__ == "__main__":
    print(json.dumps(release(ARC, sys.argv[1], json.load(sys.stdin))))
