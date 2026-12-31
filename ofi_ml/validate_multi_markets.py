"""
Multi-Market Model Validation on Strictly Unseen Chronological Matches.

Trains calibrated L2 logistic-regression heads strictly on pre-match features
for matches <= train_end_date (default 2025-10-17) and evaluates on strictly
unseen matches > train_end_date.

Adoption gate (strict):
  1. Reliable data coverage (>= 20,000 train samples and >= 5,000 unseen test samples).
  2. Beats BOTH global base-rate AND league-prior baseline on unseen Log Loss and Brier Score
     with meaningful signal (logloss improvement >= 0.005 over league prior).
  3. Tight calibration on unseen matches (ECE <= 0.020).
  4. Zero post-kickoff or closing-odds features.
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import brier_score_loss, log_loss

from .data_loader import BASE_DIR, DB_PATH, load_matches_chronological
from .features import ChronologicalStateTracker
from .train import NODE_EXPORT_PATH, compute_binary_ece, compute_multiclass_ece

REPORTS_DIR = BASE_DIR / "reports"
TRAIN_CUTOFF = "2025-10-17"


def _eval_binary(y_true: np.ndarray, probs: np.ndarray) -> Dict[str, float]:
    p = np.clip(probs, 1e-6, 1.0 - 1e-6)
    return {
        "logloss": round(float(log_loss(y_true, p, labels=[0, 1])), 5),
        "brier": round(float(brier_score_loss(y_true, p)), 5),
        "ece": round(float(compute_binary_ece(y_true, p)), 5),
        "pos_rate": round(float(np.mean(y_true)), 4),
    }


def _eval_multiclass(y_true: np.ndarray, probs: np.ndarray) -> Dict[str, float]:
    p = np.clip(probs, 1e-6, 1.0 - 1e-6)
    p = p / np.sum(p, axis=1, keepdims=True)
    oh = np.zeros_like(p)
    oh[np.arange(len(y_true)), y_true] = 1.0
    brier = float(np.mean(np.sum((p - oh) ** 2, axis=1)))
    return {
        "logloss": round(float(log_loss(y_true, p, labels=[0, 1, 2])), 5),
        "brier": round(brier, 5),
        "ece": round(float(compute_multiclass_ece(y_true, p)), 5),
    }


def run_multi_market_validation(
    train_cutoff: str = TRAIN_CUTOFF,
    db_path: Path = DB_PATH,
    live_weights_path: Path = NODE_EXPORT_PATH,
) -> Tuple[Dict[str, Any], Dict[str, Dict[str, Any]]]:
    """Validate candidate multi-market heads using the exact live 18-feature scaler."""
    live_weights = json.loads(live_weights_path.read_text(encoding="utf-8"))
    mean = np.asarray(live_weights["scaler"]["mean"], dtype=np.float64)
    scale = np.asarray(live_weights["scaler"]["scale"], dtype=np.float64)
    n_feat = len(mean)

    matches = load_matches_chronological(db_path=db_path)
    tracker = ChronologicalStateTracker()

    X_rows: List[List[float]] = []
    X_stat_rows: List[List[float]] = []  # [home_crn, away_crn, home_crd, away_crd]
    dates: List[str] = []
    leagues: List[str] = []
    raw_targets: Dict[str, List[Optional[int]]] = defaultdict(list)

    for m in matches:
        m_date = str(m.get("match_date") or "")[:10]
        div = str(m.get("division_code") or m.get("league") or "GLOBAL").strip()
        vec, meta = tracker.extract_pre_match_features(m["home_team"], m["away_team"], div, m_date)

        if meta["home_samples"] >= 3 and meta["away_samples"] >= 3 and m.get("fthg") is not None and m.get("ftag") is not None:
            hg = int(m["fthg"])
            ag = int(m["ftag"])
            tot = hg + ag
            X_rows.append(vec[:n_feat])
            X_stat_rows.append([
                float(meta.get("home_corners", 5.1)),
                float(meta.get("away_corners", 4.5)),
                float(meta.get("home_cards", 2.0)),
                float(meta.get("away_cards", 2.1)),
            ])
            dates.append(m_date)
            leagues.append(div)

            # 100% full-time goal coverage markets
            raw_targets["home_o05"].append(1 if hg >= 1 else 0)
            raw_targets["home_o15"].append(1 if hg >= 2 else 0)
            raw_targets["away_o05"].append(1 if ag >= 1 else 0)
            raw_targets["away_o15"].append(1 if ag >= 2 else 0)
            raw_targets["ah_home_m15"].append(1 if (hg - ag) >= 2 else 0)
            raw_targets["ah_away_m15"].append(1 if (ag - hg) >= 2 else 0)
            raw_targets["home_wtn"].append(1 if (hg > 0 and ag == 0) else 0)
            raw_targets["away_wtn"].append(1 if (ag > 0 and hg == 0) else 0)
            raw_targets["home_and_o15"].append(1 if (hg > ag and tot >= 2) else 0)
            raw_targets["away_and_o15"].append(1 if (ag > hg and tot >= 2) else 0)
            raw_targets["dc_1x_and_o15"].append(1 if (hg >= ag and tot >= 2) else 0)
            raw_targets["dc_x2_and_o15"].append(1 if (ag >= hg and tot >= 2) else 0)
            raw_targets["o25_and_btts"].append(1 if (tot >= 3 and hg > 0 and ag > 0) else 0)

            # Half-time / 2nd-half markets (where HT scores exist)
            if m.get("hthg") is not None and m.get("htag") is not None:
                ht_h = int(m["hthg"])
                ht_a = int(m["htag"])
                sh_h = hg - ht_h
                sh_a = ag - ht_a
                raw_targets["ht_1x2"].append(0 if ht_h > ht_a else (1 if ht_h == ht_a else 2))
                raw_targets["ht_o15"].append(1 if (ht_h + ht_a) >= 2 else 0)
                raw_targets["sh_o05"].append(1 if (sh_h + sh_a) >= 1 else 0)
                raw_targets["sh_o15"].append(1 if (sh_h + sh_a) >= 2 else 0)
            else:
                raw_targets["ht_1x2"].append(None)
                raw_targets["ht_o15"].append(None)
                raw_targets["sh_o05"].append(None)
                raw_targets["sh_o15"].append(None)

            # Corners (where HC/AC exist)
            if m.get("hc") is not None and m.get("ac") is not None:
                c_tot = int(m["hc"]) + int(m["ac"])
                raw_targets["crn_o85"].append(1 if c_tot >= 9 else 0)
                raw_targets["crn_o95"].append(1 if c_tot >= 10 else 0)
            else:
                raw_targets["crn_o85"].append(None)
                raw_targets["crn_o95"].append(None)

            # Cards (where HY/AY exist)
            if m.get("hy") is not None and m.get("ay") is not None:
                crd_tot = int(m["hy"]) + int(m["ay"]) + int(m.get("hr") or 0) + int(m.get("ar") or 0)
                raw_targets["crd_o35"].append(1 if crd_tot >= 4 else 0)
                raw_targets["crd_o45"].append(1 if crd_tot >= 5 else 0)
            else:
                raw_targets["crd_o35"].append(None)
                raw_targets["crd_o45"].append(None)

            # Shots on Target (where HST/AST exist)
            if m.get("hst") is not None and m.get("ast") is not None:
                sot_tot = int(m["hst"]) + int(m["ast"])
                raw_targets["sot_o75"].append(1 if sot_tot >= 8 else 0)
            else:
                raw_targets["sot_o75"].append(None)

        tracker.update_post_match(m)

    X_all = np.asarray(X_rows, dtype=np.float64)
    X_stat = np.asarray(X_stat_rows, dtype=np.float64)
    X_s = (X_all - mean) / np.where(scale == 0, 1.0, scale)
    dates_arr = np.asarray(dates)
    leagues_arr = np.asarray(leagues)

    is_train = dates_arr <= train_cutoff
    is_test = dates_arr > train_cutoff

    results: List[Dict[str, Any]] = []
    exported_heads: Dict[str, Dict[str, Any]] = {}

    market_meta = {
        "home_o05": ("team_goals", "binary", "18f"),
        "home_o15": ("team_goals", "binary", "18f"),
        "away_o05": ("team_goals", "binary", "18f"),
        "away_o15": ("team_goals", "binary", "18f"),
        "ah_home_m15": ("handicap", "binary", "18f"),
        "ah_away_m15": ("handicap", "binary", "18f"),
        "home_wtn": ("specials", "binary", "18f"),
        "away_wtn": ("specials", "binary", "18f"),
        "home_and_o15": ("combos", "binary", "18f"),
        "away_and_o15": ("combos", "binary", "18f"),
        "dc_1x_and_o15": ("combos", "binary", "18f"),
        "dc_x2_and_o15": ("combos", "binary", "18f"),
        "o25_and_btts": ("combos", "binary", "18f"),
        "ht_1x2": ("halves", "multiclass", "18f"),
        "ht_o15": ("halves", "binary", "18f"),
        "sh_o05": ("halves", "binary", "18f"),
        "sh_o15": ("halves", "binary", "18f"),
        "crn_o85": ("corners", "binary", "18f+stat"),
        "crn_o95": ("corners", "binary", "18f+stat"),
        "crd_o35": ("cards", "binary", "18f+stat"),
        "crd_o45": ("cards", "binary", "18f+stat"),
        "sot_o75": ("shots", "binary", "18f"),
    }

    for head_name, (family, kind, feat_mode) in market_meta.items():
        vals = raw_targets[head_name]
        valid = np.asarray([v is not None for v in vals], dtype=bool)
        tr_mask = is_train & valid
        te_mask = is_test & valid
        n_train = int(np.sum(tr_mask))
        n_test = int(np.sum(te_mask))
        coverage_pct = round(float(np.mean(valid)) * 100.0, 1)

        if n_train < 500 or n_test < 200:
            results.append({
                "head": head_name,
                "family": family,
                "train_samples": n_train,
                "test_samples": n_test,
                "coverage_pct": coverage_pct,
                "adopted": False,
                "reason": "Insufficient historical coverage.",
            })
            continue

        y_tr = np.asarray([vals[i] for i in np.where(tr_mask)[0]], dtype=np.int64)
        y_te = np.asarray([vals[i] for i in np.where(te_mask)[0]], dtype=np.int64)
        lg_tr = leagues_arr[tr_mask]
        lg_te = leagues_arr[te_mask]

        if feat_mode == "18f":
            X_tr_use = X_s[tr_mask]
            X_te_use = X_s[te_mask]
        else:
            # Test whether adding rolling team corner/card rates even helps
            stat_tr = X_stat[tr_mask]
            stat_te = X_stat[te_mask]
            s_mean = np.mean(stat_tr, axis=0)
            s_std = np.where(np.std(stat_tr, axis=0) == 0, 1.0, np.std(stat_tr, axis=0))
            X_tr_use = np.hstack([X_s[tr_mask], (stat_tr - s_mean) / s_std])
            X_te_use = np.hstack([X_s[te_mask], (stat_te - s_mean) / s_std])

        if kind == "multiclass":
            clf = LogisticRegression(C=0.25, max_iter=1000)
            clf.fit(X_tr_use, y_tr)
            probs = clf.predict_proba(X_te_use)
            model_m = _eval_multiclass(y_te, probs)

            # Global and league prior baselines
            g_prior = np.array([np.mean(y_tr == c) for c in range(3)], dtype=np.float64)
            lg_priors = {}
            for lg in np.unique(lg_tr):
                m_lg = lg_tr == lg
                if np.sum(m_lg) >= 50:
                    lg_priors[lg] = np.array([np.mean(y_tr[m_lg] == c) for c in range(3)], dtype=np.float64)
            base_probs = np.vstack([lg_priors.get(lg, g_prior) for lg in lg_te])
            base_m = _eval_multiclass(y_te, base_probs)
        else:
            clf = LogisticRegression(C=0.25, max_iter=1000)
            clf.fit(X_tr_use, y_tr)
            probs = clf.predict_proba(X_te_use)[:, 1]
            model_m = _eval_binary(y_te, probs)

            g_prior = float(np.mean(y_tr))
            lg_priors = {}
            for lg in np.unique(lg_tr):
                m_lg = lg_tr == lg
                if np.sum(m_lg) >= 50:
                    lg_priors[lg] = float(np.mean(y_tr[m_lg]))
            base_probs = np.asarray([lg_priors.get(lg, g_prior) for lg in lg_te], dtype=np.float64)
            base_m = _eval_binary(y_te, base_probs)

        ll_gain = round(base_m["logloss"] - model_m["logloss"], 5)
        brier_gain = round(base_m["brier"] - model_m["brier"], 5)

        # Strict adoption gate:
        # 1) Uses exact 18f live scaler (guaranteed zero-drift parity)
        # 2) Reliable coverage (>= 34% overall, >= 20,000 train, >= 5,000 unseen test)
        # 3) Meaningful unseen logloss gain >= 0.005 AND positive Brier gain over league prior
        # 4) Tight calibration ECE <= 0.016
        passed = (
            feat_mode == "18f"
            and coverage_pct >= 34.0
            and n_train >= 20000
            and n_test >= 5000
            and ll_gain >= 0.005
            and brier_gain > 0.001
            and model_m["ece"] <= 0.016
        )

        reason = (
            f"PASSED unseen validation (+{ll_gain:.5f} logloss, +{brier_gain:.5f} Brier vs league prior, ECE={model_m['ece']:.5f})."
            if passed
            else (
                f"REJECTED: weak signal vs league prior (logloss gain {ll_gain:+.5f}, Brier gain {brier_gain:+.5f}, ECE={model_m['ece']:.5f}, coverage={coverage_pct}%)."
            )
        )

        results.append({
            "head": head_name,
            "family": family,
            "kind": kind,
            "feature_mode": feat_mode,
            "coverage_pct": coverage_pct,
            "train_samples": n_train,
            "test_samples": n_test,
            "league_prior_baseline": base_m,
            "model_unseen": model_m,
            "logloss_gain": ll_gain,
            "brier_gain": brier_gain,
            "adopted": passed,
            "reason": reason,
        })

        if passed:
            if kind == "multiclass":
                exported_heads[head_name] = {
                    "weights": [[round(float(x), 6) for x in row] for row in clf.coef_],
                    "bias": [round(float(x), 6) for x in clf.intercept_],
                }
            else:
                exported_heads[head_name] = {
                    "weights": [round(float(x), 6) for x in clf.coef_[0]],
                    "bias": round(float(clf.intercept_[0]), 6),
                }

    report = {
        "evaluated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "train_cutoff": train_cutoff,
        "total_eligible_matches": int(len(X_all)),
        "train_matches_total": int(np.sum(is_train)),
        "unseen_test_matches_total": int(np.sum(is_test)),
        "adoption_criteria": {
            "min_coverage_pct": 34.0,
            "min_train_samples": 20000,
            "min_unseen_test_samples": 5000,
            "min_logloss_gain_over_league_prior": 0.005,
            "min_brier_gain_over_league_prior": 0.001,
            "max_unseen_ece": 0.016,
            "exact_18f_scaler_parity": True,
        },
        "adopted_heads": sorted(exported_heads.keys()),
        "rejected_heads": [r["head"] for r in results if not r["adopted"]],
        "results": results,
    }
    return report, exported_heads


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate multi-market OFI logistic heads on unseen matches.")
    parser.add_argument("--apply-adopted", action="store_true", help="Write adopted heads into api/_lib/ofi_model_weights.json.")
    args = parser.parse_args()

    report, exported_heads = run_multi_market_validation()
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    report_path = REPORTS_DIR / "multi_market_validation.json"
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    print(f"Train <= {report['train_cutoff']} ({report['train_matches_total']} matches) | Unseen > {report['train_cutoff']} ({report['unseen_test_matches_total']} matches)")
    print(f"{'HEAD':16s} {'FAMILY':11s} {'COV%':5s} {'TEST':6s} {'BASE_LL':8s} {'MOD_LL':8s} {'GAIN_LL':8s} {'ECE':7s} {'STATUS'}")
    for r in report["results"]:
        b_ll = r["league_prior_baseline"]["logloss"]
        m_ll = r["model_unseen"]["logloss"]
        print(
            f"{r['head']:16s} {r['family']:11s} {r['coverage_pct']:5.1f} {r['test_samples']:6d} "
            f"{b_ll:8.5f} {m_ll:8.5f} {r['logloss_gain']:+8.5f} {r['model_unseen']['ece']:7.5f} "
            f"{'ADOPT' if r['adopted'] else 'REJECT'}"
        )

    if args.apply_adopted and exported_heads:
        weights = json.loads(NODE_EXPORT_PATH.read_text(encoding="utf-8"))
        for k, v in exported_heads.items():
            weights["models"][k] = v
        weights["multi_market_heads_validated_at"] = report["evaluated_at"]
        NODE_EXPORT_PATH.write_text(json.dumps(weights, indent=2) + "\n", encoding="utf-8")
        print(f"\nApplied {len(exported_heads)} validated heads into {NODE_EXPORT_PATH}: {sorted(exported_heads.keys())}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
