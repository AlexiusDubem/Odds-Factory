"""
Build Adaptive Calibration Priors from the real OFI historical football warehouse.

Uses pure Python stdlib (sqlite3, math, json, collections) — zero external dependencies.
Reads strictly pre-match bookmaker odds (odds_h, odds_d, odds_a, odds_o25, odds_u25)
and actual full-time / half-time outcomes (fthg, ftag, hthg, htag) to compute empirical
calibration gaps, hit rates, ROI, Brier scores, and bounded league/market reliability
adjustments for `api/_lib/self-learning.js`.
"""

from __future__ import annotations

import json
import math
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "data" / "ofi_warehouse.db"
OUTPUT_PATH = BASE_DIR.parent / "api" / "_lib" / "ofi_adaptive_priors.json"

ODDS_BUCKETS = [
    ("1.10-1.30", 1.10, 1.30),
    ("1.30-1.55", 1.30, 1.55),
    ("1.55-1.90", 1.55, 1.90),
    ("1.90-2.50", 1.90, 2.50),
    ("2.50+", 2.50, 100.0),
]


def get_odds_bucket(odds: float) -> str:
    for label, lo, hi in ODDS_BUCKETS:
        if lo <= odds < hi:
            return label
    return "2.50+" if odds >= 2.50 else "1.10-1.30"


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def _norm_key(val: str) -> str:
    return " ".join(str(val or "").strip().lower().split())


def _safe_odds(raw: Any) -> Optional[float]:
    try:
        v = float(raw)
        if math.isfinite(v) and v > 1.01 and v < 50.0:
            return v
    except (TypeError, ValueError):
        pass
    return None


def _new_stat() -> Dict[str, float]:
    return {
        "n": 0,
        "w_n": 0.0,
        "wins": 0,
        "w_wins": 0.0,
        "w_expected": 0.0,
        "w_profit": 0.0,
        "w_brier": 0.0,
    }


def _update_stat(st: Dict[str, float], won: int, fair_prob: float, odds: float, weight: float) -> None:
    st["n"] += 1
    st["w_n"] += weight
    st["wins"] += won
    st["w_wins"] += weight * won
    st["w_expected"] += weight * fair_prob
    profit = (odds - 1.0) if won == 1 else -1.0
    st["w_profit"] += weight * profit
    st["w_brier"] += weight * ((won - fair_prob) ** 2)


def _finalize_stat(st: Dict[str, float], shrink_k: float = 150.0) -> Dict[str, Any]:
    n = int(st["n"])
    w_n = st["w_n"]
    if n == 0 or w_n <= 0:
        return {}
    hit_rate = st["w_wins"] / w_n
    raw_hit_rate = st["wins"] / n
    expected_hit_rate = st["w_expected"] / w_n
    cal_delta = hit_rate - expected_hit_rate
    roi = st["w_profit"] / w_n
    brier = st["w_brier"] / w_n
    shrink = w_n / (w_n + shrink_k)
    # Bounded reliability adjustment strictly in [-0.08, +0.06]
    adj = _clamp(cal_delta * 1.15 * shrink, -0.08, 0.06)
    return {
        "sampleSize": n,
        "wins": int(st["wins"]),
        "losses": int(n - st["wins"]),
        "hitRate": round(hit_rate, 4),
        "rawHitRate": round(raw_hit_rate, 4),
        "expectedHitRate": round(expected_hit_rate, 4),
        "calibrationDelta": round(cal_delta, 4),
        "roi": round(roi, 4),
        "brierScore": round(brier, 4),
        "reliabilityAdjustment": round(adj, 4),
    }


def build_adaptive_priors(db_path: Path = DB_PATH, output_path: Path = OUTPUT_PATH) -> Dict[str, Any]:
    if not db_path.exists():
        raise FileNotFoundError(f"Warehouse DB not found: {db_path}")

    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()

    total_rows, min_date, max_date = cur.execute(
        "SELECT COUNT(*), MIN(match_date), MAX(match_date) FROM matches WHERE fthg IS NOT NULL AND ftag IS NOT NULL"
    ).fetchone()

    query = """
        SELECT match_date, league, division_code, fthg, ftag, hthg, htag,
               odds_h, odds_d, odds_a, odds_o25, odds_u25,
               open_odds_h, open_odds_d, open_odds_a, open_odds_o25, open_odds_u25
        FROM matches
        WHERE fthg IS NOT NULL AND ftag IS NOT NULL
        ORDER BY match_date ASC
    """

    market_buckets: Dict[str, Dict[str, float]] = defaultdict(_new_stat)
    league_stats: Dict[str, Dict[str, Any]] = {}

    for row in cur.execute(query):
        (
            match_date, league, div_code, fthg, ftag, hthg, htag,
            odds_h, odds_d, odds_a, odds_o25, odds_u25,
            open_h, open_d, open_a, open_o25, open_u25,
        ) = row

        hg = int(fthg)
        ag = int(ftag)
        total_goals = hg + ag
        date_str = str(match_date or "")[:10]
        weight = 2.0 if date_str >= "2023-01-01" else 1.0

        # Prefer strictly pre-match opening odds when present, else standard pre-match odds
        oh = _safe_odds(open_h) or _safe_odds(odds_h)
        od = _safe_odds(open_d) or _safe_odds(odds_d)
        oa = _safe_odds(open_a) or _safe_odds(odds_a)
        oo25 = _safe_odds(open_o25) or _safe_odds(odds_o25)
        ou25 = _safe_odds(open_u25) or _safe_odds(odds_u25)

        lg_name = str(league or div_code or "Unknown").strip()
        lg_key = _norm_key(lg_name)
        if lg_key not in league_stats:
            league_stats[lg_key] = {
                "league": lg_name,
                "divisionCode": str(div_code or "").strip(),
                "matches": 0,
                "goalsSum": 0.0,
                "goalsSqSum": 0.0,
                "o25Hits": 0,
                "bttsHits": 0,
                "ht05Hits": 0,
                "htMatches": 0,
                "favStat": _new_stat(),
                "o25Stat": _new_stat(),
            }
        ls = league_stats[lg_key]
        ls["matches"] += 1
        ls["goalsSum"] += total_goals
        ls["goalsSqSum"] += total_goals * total_goals
        if total_goals >= 3:
            ls["o25Hits"] += 1
        if hg > 0 and ag > 0:
            ls["bttsHits"] += 1
        if hthg is not None and htag is not None:
            ls["htMatches"] += 1
            if int(hthg) + int(htag) >= 1:
                ls["ht05Hits"] += 1

        # 1X2 & Favorite / Draw calibration
        if oh and od and oa:
            inv_sum = (1.0 / oh) + (1.0 / od) + (1.0 / oa)
            ph = (1.0 / oh) / inv_sum
            pd = (1.0 / od) / inv_sum
            pa = (1.0 / oa) / inv_sum

            _update_stat(market_buckets[f"football|match_result|{get_odds_bucket(oh)}"], 1 if hg > ag else 0, ph, oh, weight)
            _update_stat(market_buckets[f"football|match_result|{get_odds_bucket(oa)}"], 1 if ag > hg else 0, pa, oa, weight)
            _update_stat(market_buckets[f"football|match_result|{get_odds_bucket(od)}"], 1 if hg == ag else 0, pd, od, weight)

            # Synthetic double-chance calibration from fair 1X2 prices (no fabricated odds)
            p_1x = ph + pd
            p_x2 = pd + pa
            if p_1x > 0.05:
                fair_dc_1x = 1.0 / (p_1x * inv_sum) if inv_sum > 0 else 1.0 / p_1x
                if fair_dc_1x >= 1.10:
                    _update_stat(
                        market_buckets[f"football|double_chance|{get_odds_bucket(fair_dc_1x)}"],
                        1 if hg >= ag else 0,
                        p_1x,
                        min(fair_dc_1x, 5.0),
                        weight,
                    )
            if p_x2 > 0.05:
                fair_dc_x2 = 1.0 / (p_x2 * inv_sum) if inv_sum > 0 else 1.0 / p_x2
                if fair_dc_x2 >= 1.10:
                    _update_stat(
                        market_buckets[f"football|double_chance|{get_odds_bucket(fair_dc_x2)}"],
                        1 if ag >= hg else 0,
                        p_x2,
                        min(fair_dc_x2, 5.0),
                        weight,
                    )

            # Favorite hit rate inside each league
            if oh <= oa:
                _update_stat(ls["favStat"], 1 if hg > ag else 0, ph, oh, weight)
            else:
                _update_stat(ls["favStat"], 1 if ag > hg else 0, pa, oa, weight)

        # Over / Under 2.5 calibration
        if oo25 and ou25:
            inv_ou = (1.0 / oo25) + (1.0 / ou25)
            p_o25 = (1.0 / oo25) / inv_ou
            p_u25 = (1.0 / ou25) / inv_ou
            _update_stat(market_buckets[f"football|goals|{get_odds_bucket(oo25)}"], 1 if total_goals >= 3 else 0, p_o25, oo25, weight)
            _update_stat(market_buckets[f"football|goals|{get_odds_bucket(ou25)}"], 1 if total_goals <= 2 else 0, p_u25, ou25, weight)
            _update_stat(ls["o25Stat"], 1 if total_goals >= 3 else 0, p_o25, oo25, weight)

    conn.close()

    final_buckets: Dict[str, Any] = {}
    for k in sorted(market_buckets.keys()):
        fin = _finalize_stat(market_buckets[k], shrink_k=200.0)
        if fin:
            final_buckets[k] = fin

    final_leagues: Dict[str, Any] = {}
    ranked_leagues: List[Dict[str, Any]] = []
    for lg_key, ls in league_stats.items():
        m = ls["matches"]
        if m < 100:
            continue
        mean_g = ls["goalsSum"] / m
        var_g = max(0.0, (ls["goalsSqSum"] / m) - (mean_g * mean_g))
        fav_fin = _finalize_stat(ls["favStat"], shrink_k=120.0)
        o25_fin = _finalize_stat(ls["o25Stat"], shrink_k=120.0)
        # Blend favorite calibration and O2.5 calibration where present
        deltas = []
        if fav_fin:
            deltas.append(fav_fin["reliabilityAdjustment"])
        if o25_fin:
            deltas.append(o25_fin["reliabilityAdjustment"])
        rel_adj = _clamp(sum(deltas) / len(deltas), -0.08, 0.06) if deltas else 0.0
        entry = {
            "league": ls["league"],
            "divisionCode": ls["divisionCode"],
            "matches": m,
            "avgGoals": round(mean_g, 3),
            "goalVariance": round(var_g, 3),
            "over25Rate": round(ls["o25Hits"] / m, 4),
            "bttsRate": round(ls["bttsHits"] / m, 4),
            "htOver05Rate": round(ls["ht05Hits"] / ls["htMatches"], 4) if ls["htMatches"] > 0 else None,
            "favoriteStats": fav_fin or None,
            "over25Stats": o25_fin or None,
            "reliabilityAdjustment": round(rel_adj, 4),
        }
        final_leagues[lg_key] = entry
        ranked_leagues.append(entry)

    # Human-readable summary bullets derived strictly from computed data
    bullets: List[str] = []
    if final_buckets:
        best_bucket = max(final_buckets.items(), key=lambda kv: kv[1]["calibrationDelta"])
        worst_bucket = min(final_buckets.items(), key=lambda kv: kv[1]["calibrationDelta"])
        bullets.append(
            f"Best-calibrated bucket: {best_bucket[0].replace('|', ' / ')} "
            f"(hit {round(best_bucket[1]['hitRate']*100,1)}% vs {round(best_bucket[1]['expectedHitRate']*100,1)}% expected, n={best_bucket[1]['sampleSize']})."
        )
        bullets.append(
            f"Most overpriced / underperforming bucket: {worst_bucket[0].replace('|', ' / ')} "
            f"(hit {round(worst_bucket[1]['hitRate']*100,1)}% vs {round(worst_bucket[1]['expectedHitRate']*100,1)}% expected, n={worst_bucket[1]['sampleSize']})."
        )
    if ranked_leagues:
        with_fav = [l for l in ranked_leagues if l.get("favoriteStats") and l["matches"] >= 500]
        if with_fav:
            top_lg = max(with_fav, key=lambda l: l["reliabilityAdjustment"])
            var_lg = max(with_fav, key=lambda l: l["goalVariance"])
            bullets.append(
                f"Most predictable favorites (n>=500): {top_lg['league']} "
                f"(fav hit {round(top_lg['favoriteStats']['hitRate']*100,1)}% vs {round(top_lg['favoriteStats']['expectedHitRate']*100,1)}% expected, adj {top_lg['reliabilityAdjustment']:+.3f})."
            )
            bullets.append(
                f"Highest goal variance league: {var_lg['league']} "
                f"(avg {var_lg['avgGoals']} goals, var {var_lg['goalVariance']})."
            )

    payload = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "warehouseMatches": int(total_rows or 0),
        "dateRange": [str(min_date or ""), str(max_date or "")],
        "recencyRule": "2x weight on matches >= 2023-01-01; pre-match opening odds preferred over closing",
        "marketBuckets": final_buckets,
        "leagues": final_leagues,
        "summaryBullets": bullets,
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = output_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(output_path)
    return payload


if __name__ == "__main__":
    res = build_adaptive_priors()
    print(
        json.dumps(
            {
                "warehouseMatches": res["warehouseMatches"],
                "dateRange": res["dateRange"],
                "bucketsCount": len(res["marketBuckets"]),
                "leaguesCount": len(res["leagues"]),
                "summaryBullets": res["summaryBullets"],
            },
            indent=2,
        )
    )
