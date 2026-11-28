"""Fetch the registered historical questions. Archive anonymous features and dated answers separately."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
DATES = ("2024-02-06 2024-03-05 2024-04-16 2024-09-10 2024-10-15 2024-11-12 "
         "2025-01-14 2025-02-11 2025-03-11 2025-04-01 2025-06-10 2025-07-08 "
         "2025-09-09 2025-10-14 2025-11-11 2025-12-09").split()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def write(path, data):
    with path.open("xb") as out:
        out.write(encoded(data))


def page(date):
    url = "https://questions-statements-api.parliament.uk/api/writtenquestions/questions?" + urlencode({
        "tabledWhenFrom": date, "tabledWhenTo": date, "includeWithdrawn": "false", "take": 100,
        "skip": 0, "expandMember": "false", "includeTotalResults": "true"})
    receipt = {"date": date, "url": url, "attempts": []}
    for _ in range(2):
        p = subprocess.run(["curl", "--silent", "--show-error", "--location", "--max-time", "25",
                            "--max-filesize", "8388608", "--write-out", "\n%{http_code}", url],
                           capture_output=True, timeout=30)
        raw, _, status = p.stdout.rpartition(b"\n")
        http = int(status) if status.isdigit() else 0
        receipt["attempts"].append({"http": http, "exit": p.returncode, "bytes": len(raw)})
        if http == 200 and not p.returncode:
            result = json.loads(raw)
            rows = [r["value"] for r in result["results"]]
            if len(rows) > 100 or any(r["dateTabled"][:10] != date for r in rows):
                raise ValueError("Unexpected API date or row count")
            receipt.update(rawSha256=digest(raw), available=result["totalResults"], retrieved=len(rows))
            return receipt, rows
        if http == 429 or 400 <= http < 500:
            break
    return {**receipt, "failed": True}, []


def main(dest):
    dest.mkdir(exist_ok=False)
    receipts, intake, truth, seen, titles = [], [], [], set(), set()
    dictionary, addresses = {}, {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        for (receipt, rows) in pool.map(page, DATES):
            date = receipt["date"]
            counts = Counter()
            for r in sorted(rows, key=lambda r: r["id"]):
                if r.get("isWithdrawn"):
                    counts["withdrawn"] += 1
                    continue
                key = str(r["id"])
                words = re.findall(r"[a-z]+", (r.get("heading") or "").lower())
                if not words:
                    counts["emptyTitle"] += 1
                    continue
                bag = digest(encoded(sorted(words)))
                if key in seen or bag in titles:
                    counts["duplicate"] += 1
                    continue
                titles.add(bag)
                seen.add(key)
                match = re.match(r"\s*to ask\s+([^,\n]{1,160}),", (r.get("questionText") or "").lower())
                office = " ".join(re.findall(r"[a-z]+", match.group(1))) if match else ""
                addr = addresses.setdefault(office, len(addresses) + 1) if office else 0
                codes = [dictionary.setdefault(w, len(dictionary) + 1) for w in words]
                intake.append({"id": key, "date": date, "title": codes, "address": addr, "cohortSha256": bag})
                when = (r.get("dateAnswered") or "")[:10]
                label = r.get("answeringBodyId")
                valid = isinstance(label, int) and when and date <= when <= "2026-01-31"
                truth.append({"id": key, "queue": "body-" + str(label) if valid else None,
                              "answered": when if valid else None})
                counts["retained"] += 1
            receipt["counts"] = dict(counts)
            receipts.append(receipt)
    write(dest / "business-intake.json", intake)
    write(dest / "business-truth.json", truth)
    write(dest / "business-acquisition.json", {"schemaVersion": 1, "retrievedUtc": datetime.now(timezone.utc).isoformat(),
          "dates": receipts, "intakeSha256": digest(encoded(intake)), "truthSha256": digest(encoded(truth)),
          "source": "UK Parliament Written Questions API", "license": "Open Parliament Licence v3.0",
          "protocolSha256": digest((HERE / "business-protocol.md").read_bytes())})
    print([(r["date"], r["counts"].get("retained",0)) for r in receipts])


if __name__ == "__main__":
    main(Path(sys.argv[1]))
