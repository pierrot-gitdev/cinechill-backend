"""Dépouille un duel : python3 duel-read.py <tag>[,<tag>]."""
import glob
import json
import os
import random
import sys

os.chdir(os.environ.get("SIM_DATA", os.path.expanduser("~/.cache/cinechill-simulation")))
SOURCES = ["avant", "apres", "like", "tmdb", "hasard"]
rows = []
for tag in sys.argv[1].split(","):
    for path in sorted(glob.glob(f"judge/{tag}-*.json")):
        answers = path.replace(".json", ".txt")
        if not os.path.exists(answers):
            print("non jugé :", path)
            continue
        part = json.load(open(path))["part"]
        for line in open(answers).read().split("\n"):
            cells = line.split("|")
            if len(cells) < 3:
                continue
            try:
                item = part[int(cells[0]) - 1]["items"][ord(cells[1]) - 97]
            except (ValueError, IndexError):
                continue
            note = cells[2].strip()
            item["note"] = None if note == "?" else int(note[0])
            item["envie"] = cells[3].strip()[:1] if len(cells) > 3 else ""
        rows += part


def mean(values):
    return sum(values) / len(values) if values else float("nan")


def good(events, source, least=2):
    return mean([i["note"] >= least for e in events for i in e["items"]
                 if source in i["src"] and i.get("note") is not None])


def interval(events, measure):
    random.seed(3)
    draws = sorted(measure([random.choice(events) for _ in events]) for _ in range(500))
    return f"[{100 * draws[12]:.0f};{100 * draws[487]:.0f}]"


for kind in ["reponse", "nu", "second", "retouche", "tout"]:
    events = [e for e in rows if kind in ("tout", e["k"])]
    if not events:
        continue
    print(f"{kind:9}{len(events):4} soirées")
    for source in SOURCES:
        print(f"   {source:7} bons {100 * good(events, source):3.0f} % "
              f"{interval(events, lambda x: good(x, source))}"
              f"  hors sujet {100 * (1 - good(events, source, 1)):.0f} %")
    print("   écart après - avant", interval(events, lambda x: good(x, "apres") - good(x, "avant")))
for source in SOURCES:
    worn = [i["envie"] == "o" for e in rows for i in e["items"]
            if source in i["src"] and i.get("envie") in ("o", "n")]
    if worn:
        print(f"envie portée, {source} : {100 * mean(worn):.0f} % ({len(worn)})")
