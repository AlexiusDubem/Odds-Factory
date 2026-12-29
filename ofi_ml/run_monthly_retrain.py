"""
Monthly Continuous Learning Retrain Gate (GitHub Actions + manual CLI).

Rules:
- Evaluates on the latest 8 weeks ([max_date - 56 days, max_date]) ONLY if:
  1. Neither the live model (persisted in `ofi_ml/live_model_state.json`) nor the candidate trained on those 8 weeks.
  2. There are at least `min_test_matches` (default 500) matches in those 8 weeks; otherwise WAIT.
- Never uses closing odds as pre-match features.
- Promotes ONLY if candidate log loss <= live log loss, Brier <= live Brier, at least one strictly improves, and calibration ECE <= live ECE.
- Commits only weights, profiles, live_model_state.json, and reports.
- On any failure, keeps old model untouched and alerts on Telegram.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import traceback
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from sklearn.metrics import log_loss

from .data_loader import BASE_DIR, DB_PATH, load_matches_chronological
from .features import ChronologicalStateTracker
from .sync_weekly_data import export_live_profiles, run_weekly_sync
from .telegram_alert import send_telegram_alert
from .train import (
    CANDIDATES_DIR,
    LIVE_PROFILES_PATH,
    NODE_EXPORT_PATH,
    run_training,
)

LIVE_STATE_PATH = BASE_DIR / "live_model_state.json"
REPORTS_DIR = BASE_DIR / "reports"
ROLLBACK_CMD = 'git checkout HEAD~1 -- api/_lib/ofi_model_weights.json api/_lib/ofi_live_profiles.json ofi_ml/live_model_state.json && git commit -m "revert(ml): rollback OFI model weights" && git push origin main'


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=1, keepdims=True)
    exps = np.exp(shifted)
    return exps / np.sum(exps, axis=1, keepdims=True)


def _multiclass_brier(y_true: np.ndarray, probs: np.ndarray) -> float:
    oh = np.zeros_like(probs)
    oh[np.arange(len(y_true)), y_true] = 1.0
    return float(np.mean(np.sum((probs - oh) ** 2, axis=1)))


def _multiclass_ece(y_true: np.ndarray, probs: np.ndarray, n_bins: int = 10) -> float:
    conf = np.max(probs, axis=1)
    pred = np.argmax(probs, axis=1)
    acc = (pred == y_true).astype(float)
    bins = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    for i in range(n_bins):
        mask = (conf >= bins[i]) & (conf < bins[i + 1] if i < n_bins - 1 else conf <= bins[i + 1])
        if np.any(mask):
            ece += float(np.mean(mask)) * abs(float(np.mean(acc[mask])) - float(np.mean(conf[mask])))
    return float(ece)


def evaluate_node_weights_json(weights: Dict[str, Any], X: np.ndarray, y_1x2: np.ndarray) -> Dict[str, float]:
    """Evaluate a serialized Node weights JSON (`logistic_only`) on feature matrix X and labels y_1x2 (0=H, 1=D, 2=A)."""
    mean = np.asarray(weights["scaler"]["mean"], dtype=np.float64)
    scale = np.asarray(weights["scaler"]["scale"], dtype=np.float64)
    n_feat = len(mean)
    X_used = X[:, :n_feat]
    X_s = (X_used - mean) / np.where(scale == 0, 1.0, scale)

    m1x2 = weights["models"]["res_1x2"]
    W = np.asarray(m1x2["weights"], dtype=np.float64)  # shape (3, n_feat)
    b = np.asarray(m1x2["bias"], dtype=np.float64)     # shape (3,)
    logits = X_s @ W.T + b
    probs = np.clip(_softmax(logits), 1e-6, 1.0 - 1e-6)
    probs = probs / np.sum(probs, axis=1, keepdims=True)

    return {
        "logloss_1x2": round(float(log_loss(y_1x2, probs, labels=[0, 1, 2])), 5),
        "brier_1x2": round(_multiclass_brier(y_1x2, probs), 5),
        "ece_1x2": round(_multiclass_ece(y_1x2, probs), 5),
        "samples": int(len(y_1x2)),
    }


def _extract_window_dataset(matches: List[Dict[str, Any]], test_start_date: str) -> Tuple[np.ndarray, np.ndarray]:
    tracker = ChronologicalStateTracker()
    X_test, y_test = [], []
    for m in matches:
        mdate = str(m.get("match_date") or "")[:10]
        div = str(m.get("division_code") or m.get("league") or "GLOBAL").strip()
        vec, _ = tracker.extract_pre_match_features(m["home_team"], m["away_team"], div, mdate)
        if mdate >= test_start_date and m.get("fthg") is not None and m.get("ftag") is not None:
            hg, ag = int(m["fthg"]), int(m["ftag"])
            y_val = 0 if hg > ag else (1 if hg == ag else 2)
            X_test.append(vec)
            y_test.append(y_val)
        tracker.update_post_match(m)
    return np.asarray(X_test, dtype=np.float64), np.asarray(y_test, dtype=np.int64)


def run_monthly_retrain(
    skip_download: bool = False,
    min_test_matches: int = 500,
    window_days: int = 56,
    db_path: Path = DB_PATH,
    live_state_path: Path = LIVE_STATE_PATH,
    live_weights_path: Path = NODE_EXPORT_PATH,
    live_profiles_path: Path = LIVE_PROFILES_PATH,
    candidates_dir: Path = CANDIDATES_DIR,
    reports_dir: Path = REPORTS_DIR,
    min_train_samples: int = 300,
) -> Dict[str, Any]:
    reports_dir.mkdir(parents=True, exist_ok=True)
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    if not skip_download:
        run_weekly_sync(backup=False, refresh_profiles=False, db_path=db_path, profiles_output_path=live_profiles_path)

    live_state = json.loads(live_state_path.read_text(encoding="utf-8"))
    live_weights = json.loads(live_weights_path.read_text(encoding="utf-8"))
    live_version = str(live_state.get("version") or live_weights.get("version") or "unknown")
    live_cutoff = str(live_state.get("train_end_date") or "")

    matches = load_matches_chronological(db_path=db_path)
    if not matches:
        raise RuntimeError("No matches available in warehouse DB.")

    max_date_str = max(str(m.get("match_date") or "")[:10] for m in matches)
    max_dt = date.fromisoformat(max_date_str)
    test_start_dt = max_dt - timedelta(days=window_days)
    test_start_date = test_start_dt.isoformat()
    max_train_date = (test_start_dt - timedelta(days=1)).isoformat()

    # Guard 1: Neither live model nor candidate may have trained on the 8-week test window
    if live_cutoff and live_cutoff >= test_start_date:
        report = {
            "run_at": now_iso,
            "status": "waiting_for_unseen_window",
            "promoted": False,
            "reason": f"Live model ({live_version}) trained up to {live_cutoff}, which overlaps the 8-week test window starting {test_start_date}. Waiting until 8 full unseen weeks accumulate.",
            "live_version": live_version,
            "live_train_end_date": live_cutoff,
            "test_window": [test_start_date, max_date_str],
            "rollback_command": ROLLBACK_CMD,
        }
        _write_monthly_report(reports_dir, report)
        return report

    X_test, y_test = _extract_window_dataset(matches, test_start_date)

    # Guard 2: Enough unseen matches in the 8-week window
    if len(y_test) < min_test_matches:
        report = {
            "run_at": now_iso,
            "status": "waiting_for_more_matches",
            "promoted": False,
            "reason": f"Only {len(y_test)} unseen matches in [{test_start_date}, {max_date_str}] (need >= {min_test_matches}). Waiting for more results.",
            "live_version": live_version,
            "test_window": [test_start_date, max_date_str],
            "test_matches": int(len(y_test)),
            "rollback_command": ROLLBACK_CMD,
        }
        _write_monthly_report(reports_dir, report)
        return report

    # Train candidate strictly on data BEFORE the 8-week window (zero closing odds as features)
    cand_version = f"ofi-v2.monthly.{datetime.now(timezone.utc).strftime('%Y%m%d%H%M')}"
    cand_res = run_training(
        sync_first=False,
        version=cand_version,
        test_start_date=test_start_date,
        max_train_date=max_train_date,
        db_path=db_path,
        candidates_dir=candidates_dir,
        min_samples=min_train_samples,
    )
    cand_weights_path = Path(cand_res["candidate_node_weights"])
    cand_weights = json.loads(cand_weights_path.read_text(encoding="utf-8"))

    # Evaluate live model and candidate on the EXACT same 8-week unseen test set
    live_eval = evaluate_node_weights_json(live_weights, X_test, y_test)
    cand_eval = evaluate_node_weights_json(cand_weights, X_test, y_test)

    ll_ok = cand_eval["logloss_1x2"] <= live_eval["logloss_1x2"]
    br_ok = cand_eval["brier_1x2"] <= live_eval["brier_1x2"]
    any_better = (cand_eval["logloss_1x2"] < live_eval["logloss_1x2"]) or (cand_eval["brier_1x2"] < live_eval["brier_1x2"])
    ece_ok = cand_eval["ece_1x2"] <= live_eval["ece_1x2"]
    should_promote = bool(ll_ok and br_ok and any_better and ece_ok)

    if should_promote:
        tmp_w = live_weights_path.with_suffix(".json.tmp")
        tmp_w.write_text(cand_weights_path.read_text(encoding="utf-8"), encoding="utf-8")
        os.replace(tmp_w, live_weights_path)

        export_live_profiles(db_path=db_path, output_path=live_profiles_path)

        new_state = {
            "version": cand_version,
            "previous_version": live_version,
            "model_type": cand_weights.get("model_type", "logistic_only"),
            "train_end_date": max_train_date,
            "feature_count": len(cand_weights["scaler"]["mean"]),
            "promoted_at": now_iso,
            "promotion_type": "monthly_gate",
            "promotion_reason": f"Beat {live_version} on {len(y_test)} unseen matches [{test_start_date}..{max_date_str}]",
            "test_window": [test_start_date, max_date_str],
            "metrics_on_test_window": cand_eval,
            "previous_metrics_on_test_window": live_eval,
            "rollback_command": ROLLBACK_CMD,
        }
        live_state_path.write_text(json.dumps(new_state, indent=2), encoding="utf-8")
        status = "promoted"
        reason = f"Promoted {cand_version} over {live_version}: ll {live_eval['logloss_1x2']}->{cand_eval['logloss_1x2']}, brier {live_eval['brier_1x2']}->{cand_eval['brier_1x2']}, ece {live_eval['ece_1x2']}->{cand_eval['ece_1x2']}."
        send_telegram_alert(f"✅ OFI Monthly Gate PROMOTED {cand_version}\n{reason}\nRollback: {ROLLBACK_CMD}")
    else:
        status = "kept_live"
        reason = f"Kept {live_version}: candidate {cand_version} did not pass strict gate (ll_ok={ll_ok}, br_ok={br_ok}, any_better={any_better}, ece_ok={ece_ok})."

    report = {
        "run_at": now_iso,
        "status": status,
        "promoted": should_promote,
        "reason": reason,
        "live_version": live_version,
        "candidate_version": cand_version,
        "candidate_train_end_date": max_train_date,
        "test_window": [test_start_date, max_date_str],
        "test_matches": int(len(y_test)),
        "live_metrics": live_eval,
        "candidate_metrics": cand_eval,
        "rollback_command": ROLLBACK_CMD,
    }
    _write_monthly_report(reports_dir, report)
    return report


def _write_monthly_report(reports_dir: Path, report: Dict[str, Any]) -> None:
    (reports_dir / "monthly_retrain_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    md = [
        "# OFI Monthly Retrain Gate Report",
        f"- **Run at:** {report['run_at']}",
        f"- **Status:** `{report['status']}` (promoted={report['promoted']})",
        f"- **Reason:** {report['reason']}",
        f"- **Test window:** {report.get('test_window')}",
    ]
    if report.get("live_metrics") and report.get("candidate_metrics"):
        lm, cm = report["live_metrics"], report["candidate_metrics"]
        md.extend([
            f"- **Live ({report['live_version']}):** logloss={lm['logloss_1x2']}, brier={lm['brier_1x2']}, ece={lm['ece_1x2']} (n={lm['samples']})",
            f"- **Candidate ({report['candidate_version']}):** logloss={cm['logloss_1x2']}, brier={cm['brier_1x2']}, ece={cm['ece_1x2']} (n={cm['samples']})",
        ])
    md.append(f"- **Rollback command:** `{report.get('rollback_command', ROLLBACK_CMD)}`")
    (reports_dir / "monthly_retrain_report.md").write_text("\n".join(md) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Run OFI monthly retrain gate.")
    parser.add_argument("--skip-download", action="store_true")
    parser.add_argument("--min-test-matches", type=int, default=500)
    args = parser.parse_args()
    try:
        report = run_monthly_retrain(
            skip_download=args.skip_download,
            min_test_matches=args.min_test_matches,
        )
        print(json.dumps(report, indent=2))
        return 0
    except Exception as exc:
        err_msg = f"⚠️ OFI Monthly Retrain FAILED (live model untouched):\n{exc}"
        print(err_msg, file=sys.stderr)
        traceback.print_exc()
        send_telegram_alert(err_msg)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
