#!/usr/bin/env python3
"""
Independent oracle for the Week 9 benchmark tiers.

Reads the RAW client sheet (biomarkerreferences.csv, windows-1252, ';' delimited) with its own
small parser. It shares no code and no data file with the product's importer, so agreement
between the two is evidence, not tautology.

Semantics are the plain mathematical ones a clinician would use:
  "<x"  -> v <  x        ">x"  -> v >  x        "<=x" / ">=x" inclusive
  "a-b" -> a <= v <= b   (both ends inclusive)
A value between two printed ranges ("4.7-5.1" then "5.2-5.4": 5.15) is reported as a GAP, not
forced into a tier: the product resolves it by rule and this script makes that visible.

Usage:
  biomarkers-oracle.py --csv FILE --queries queries.json [--out oracle.json]
        queries: [{"marker": "HbA1c", "sex": null, "value": 5.15}, ...]
  biomarkers-oracle.py --csv FILE --dump [--out dump.json]
        every sheet row with its intervals and any structural problem
  biomarkers-oracle.py --convert glucose 5.5   (independent unit arithmetic check)
"""
import argparse
import csv
import io
import json
import re
import sys

TIER_KEY = {
    "low": "low",
    "sub-optimal": "sub_optimal",
    "optimal": "optimal",
    "above optimal": "above_optimal",
    "high": "high",
}
NUM = r"-?\d+(?:\.\d+)?"


def decimals(s):
    return len(s.split(".")[1]) if "." in s else 0


def parse_interval(text):
    """-> dict(lo, hi, lo_incl, hi_incl, dec) or None when unparseable."""
    t = text.strip().replace("–", "-").replace("—", "-").replace("�", "-")
    t = t.replace("≤", "<=").replace("≥", ">=")
    m = re.fullmatch(rf"<\s*(=?)\s*({NUM})", t)
    if m:
        return dict(lo=None, hi=float(m[2]), lo_incl=False, hi_incl=bool(m[1]), dec_lo=0, dec_hi=decimals(m[2]))
    m = re.fullmatch(rf">\s*(=?)\s*({NUM})", t)
    if m:
        return dict(lo=float(m[2]), hi=None, lo_incl=bool(m[1]), hi_incl=False, dec_lo=decimals(m[2]), dec_hi=0)
    m = re.fullmatch(rf"({NUM})\s*-\s*({NUM})", t)
    if m:
        return dict(lo=float(m[1]), hi=float(m[2]), lo_incl=True, hi_incl=True, dec_lo=decimals(m[1]), dec_hi=decimals(m[2]))
    m = re.fullmatch(rf"({NUM})", t)  # a single printed value means exactly that value
    if m:
        return dict(lo=float(m[1]), hi=float(m[1]), lo_incl=True, hi_incl=True, dec_lo=decimals(m[1]), dec_hi=decimals(m[1]))
    return None


def load_rows(path):
    raw = open(path, "rb").read().decode("cp1252")
    out = []
    for r in csv.DictReader(io.StringIO(raw), delimiter=";"):
        r = {k: (None if v == "NULL" else v) for k, v in r.items()}
        labels = json.loads(r["category_labels"]) if r["category_labels"] else []
        ranges = json.loads(r["category_ranges"]) if r["category_ranges"] else []
        out.append(dict(id=int(r["id"]), panel=r["panel_name"], name=r["biomarker_name"], unit=r["unit"],
                        sex={"M": "male", "F": "female"}.get(r["gender"] or "", "any"),
                        age=r["age_range"], context=r["time_context"], labels=labels, ranges=ranges))
    return out


def analyse(row):
    """Intervals per tier plus every structural problem, judged independently."""
    problems, tiers = [], []
    quali = row["labels"] in (["Absent", "Present"], ["Absent", "Present "]) or all(
        parse_interval(x) is None for x in row["ranges"])
    if quali and not any(parse_interval(x) for x in row["ranges"]):
        return dict(kind="qualitative", tiers=[], problems=[])
    if len(row["labels"]) != len(row["ranges"]):
        problems.append(f"{len(row['labels'])} labels but {len(row['ranges'])} ranges")
    for lab, rng in zip(row["labels"], row["ranges"]):
        key = TIER_KEY.get(lab.strip().lower())
        iv = parse_interval(rng)
        if key is None:
            problems.append(f"label '{lab}' is not one of the five tiers")
        elif iv is None:
            problems.append(f"range '{rng}' unparseable")
        else:
            tiers.append(dict(tier=key, **iv))
    if tiers:
        if not any(t["tier"] == "optimal" for t in tiers):
            problems.append("no Optimal tier")
        s = sorted(tiers, key=lambda t: (-1e18 if t["lo"] is None else t["lo"], 1e18 if t["hi"] is None else t["hi"]))
        for a, b in zip(s, s[1:]):
            if a["hi"] is None or b["lo"] is None:
                problems.append(f"open end in the middle ({a['tier']} / {b['tier']})")
            elif b["lo"] < a["hi"] or (b["lo"] == a["hi"] and a["hi_incl"] and b["lo_incl"]):
                problems.append(f"{a['tier']} and {b['tier']} overlap")
            else:
                # one unit in the last printed decimal of the TWO boundary numbers facing each other
                step = 10 ** -max(a["dec_hi"], b["dec_lo"])
                eff_hi = a["hi"] if a["hi_incl"] else a["hi"] - step
                eff_lo = b["lo"] if b["lo_incl"] else b["lo"] + step
                if eff_lo - eff_hi > step * 1.0000001 + 1e-12:
                    problems.append(f"gap between {a['tier']} and {b['tier']}")
        # a lone tier open on both sides etc. is caught above
    return dict(kind="numeric", tiers=tiers, problems=problems)


def contains(t, v):
    if t["lo"] is not None and (v < t["lo"] or (v == t["lo"] and not t["lo_incl"])):
        return False
    if t["hi"] is not None and (v > t["hi"] or (v == t["hi"] and not t["hi_incl"])):
        return False
    return True


def answer(rows, q):
    cand = [r for r in rows if r["name"].lower() == q["marker"].lower()
            and (r["sex"] == (q.get("sex") or "any"))]
    if not cand:
        return dict(status="no_row")
    row, a = cand[0], analyse(cand[0])
    if a["kind"] == "qualitative":
        return dict(status="qualitative")
    if a["problems"]:
        return dict(status="problem", problems=a["problems"])
    v = float(q["value"])
    hit = [t for t in a["tiers"] if contains(t, v)]
    opt = next(t for t in a["tiers"] if t["tier"] == "optimal")
    if opt["lo"] is not None and v < opt["lo"]:
        dist = dict(direction="below", amount=round(opt["lo"] - v, 9))
    elif opt["hi"] is not None and v > opt["hi"]:
        dist = dict(direction="above", amount=round(v - opt["hi"], 9))
    else:
        dist = dict(direction="within", amount=0.0)
    if len(hit) == 1:
        return dict(status="tier", tier=hit[0]["tier"], distance=dist, unit=row["unit"])
    below = [t for t in a["tiers"] if t["hi"] is not None and t["hi"] < v]
    above = [t for t in a["tiers"] if t["lo"] is not None and t["lo"] > v]
    lo_t = max(below, key=lambda t: t["hi"])["tier"] if below else None
    hi_t = min(above, key=lambda t: t["lo"])["tier"] if above else None
    return dict(status="gap", between=[lo_t, hi_t], distance=dist, unit=row["unit"])


# Independent unit arithmetic (textbook factors, NOT copied from the product).
def convert(kind, v):
    if kind == "glucose_mmol_to_mgdl":
        return v * 18.0156
    if kind == "hba1c_pct_to_mmolmol":
        return (v - 2.15) * 10.929
    raise SystemExit(f"unknown conversion {kind}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv")
    ap.add_argument("--queries")
    ap.add_argument("--dump", action="store_true")
    ap.add_argument("--out")
    ap.add_argument("--convert", nargs=2)
    a = ap.parse_args()
    if a.convert:
        print(convert(a.convert[0], float(a.convert[1])))
        sys.exit(0)
    rows = load_rows(a.csv)
    if a.dump:
        res = [dict(id=r["id"], panel=r["panel"], name=r["name"], sex=r["sex"], age=r["age"],
                    context=r["context"], unit=r["unit"], **analyse(r)) for r in rows]
    else:
        res = [dict(q, **answer(rows, q)) for q in json.load(open(a.queries))]
    text = json.dumps(res, indent=1)
    (open(a.out, "w") if a.out else sys.stdout).write(text)
