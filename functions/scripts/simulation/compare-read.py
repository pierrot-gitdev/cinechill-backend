"""Dépouille compare.cjs : python3 compare-read.py <tag>. L'écart se lit face au premier nom."""
import glob
import json
import os
import random
import sys

os.chdir(os.environ.get("SIM_DATA", os.path.expanduser("~/.cache/cinechill-simulation")))
events, names = [], []
for path in sorted(glob.glob(f"judge/{sys.argv[1]}-*.json")):
    answers = path.replace(".json", ".txt")
    if not os.path.exists(answers):
        print("non jugé :", path)
        continue
    batch = json.load(open(path))
    names = batch["names"]
    for line in open(answers).read().split("\n"):
        cells = line.split("|")
        try:
            item = batch["part"][int(cells[0]) - 1]["items"][ord(cells[1]) - 97]
            item["note"] = None if cells[2].strip() == "?" else int(cells[2].strip()[0])
            item["envies"] = [c for c in (cells[3] if len(cells) > 3 else "") if c in "on"]
        except (ValueError, IndexError):
            continue
    events += batch["part"]


def mean(values):
    return sum(values) / len(values) if values else float("nan")


def share(rows, name, least=2):
    return 100 * mean([i["note"] >= least for e in rows for i in e["items"]
                       if name in i["src"] and i.get("note") is not None])


def interval(rows, measure):
    random.seed(3)
    draws = sorted(measure([random.choice(rows) for _ in rows]) for _ in range(600))
    return f"[{draws[15]:+.0f} ; {draws[584]:+.0f}]"


groups = [("toutes", events)]
groups += [(f"{n} réponse(s)", [e for e in events if len(e["facets"]) == n]) for n in (1, 2)]
groups += [(t, [e for e in events if e.get("tweak") == t])
           for t in ("lighter", "darker", "recent", "lesser")]
for label, rows in groups:
    if not rows:
        continue
    print(f"{label}, {len(rows)} demandes")
    for name in names + ["hasard"]:
        worn = [v == "o" for e in rows for i in e["items"] if name in i["src"]
                for v in i.get("envies", [])]
        both = lambda x: 100 * mean([
            i["note"] >= 2 and "n" not in i.get("envies", []) and "o" in i.get("envies", [])
            for e in x for i in e["items"] if name in i["src"] and i.get("note") is not None])
        gap = "" if name in (names[0], "hasard") else " écart " + interval(
            rows, lambda x: share(x, name) - share(x, names[0]))
        print(f"   {name:10} bons {share(rows, name):3.0f} %  excellents {share(rows, name, 3):3.0f} %"
              f"  hors sujet {100 - share(rows, name, 1):3.0f} %"
              f"  envie portée {100 * mean(worn):3.0f} %"
              f"  les deux {both(rows):3.0f} %{gap}")
