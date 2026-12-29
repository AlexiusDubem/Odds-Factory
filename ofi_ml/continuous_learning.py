"""
OFI Continuous Learning Engine — Post-Match Outcome Analysis & Safe Champion Gate.

Logs predictions vs settled outcomes, assigns structured error taxonomy, updates the
historical warehouse safely, and promotes newly trained candidate models ONLY when
evaluated on the exact same unseen later-match holdout set as the current champion
and strictly improving without any calibration regression.
"""

from __future__ import annotations

import pickle
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .data_loader import DB_PATH, init_db, load_matches_chronological
from .train import (
    CANDIDATES_DIR,
    CHAMPION_PKL,
    NODE_EXPORT_PATH,
    build_chronological_dataset,
    evaluate_bundle_on_dataset,
    promote_candidate,
    resolve_chronological_split,
    run_training,
)


def classify_prediction_error(
    predicted_prob: float,
    odds: float,
    actual_outcome: int,
    home_goals: Optional[int] = None,
    away_goals: Optional[int] = None,
) -> Dict[str, str]:
    """Classify why a settled leg won or lost without mutating weights impulsively."""
    if actual_outcome == -1:
        return {"category": "void_refund", "note": "Match voided or postponed."}

    implied = 1.0 / odds if odds > 1.01 else 0.5
    if actual_outcome == 1:
        return {
            "category": "calibrated_hit",
            "note": f"Hit at {round(predicted_prob * 100)}% model prob vs {round(implied * 100)}% book implied.",
        }

    # Lost prediction analysis
    if predicted_prob - implied >= 0.14:
        return {
            "category": "calibration_overconfidence",
            "note": (
                f"Model assigned {round(predicted_prob * 100)}% while market priced {round(implied * 100)}% — "
                "recalibrate aggressive positive-edge scaling in next batch."
            ),
        }
    if predicted_prob >= 0.72:
        return {
            "category": "variance_or_context_shock",
            "note": (
                f"High-probability selection ({round(predicted_prob * 100)}%) missed "
                f"(final {home_goals}-{away_goals}). Check injury/red-card/tactical shock flags."
            ),
        }
    return {
        "category": "feature_drift",
        "note": (
            f"Moderate-confidence leg ({round(predicted_prob * 100)}%) missed — "
            "scheduled for batch feature re-weighting."
        ),
    }


def record_settled_outcomes(items: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Record settled predictions and ingest full-time results into historical matches."""
    conn = init_db(DB_PATH)
    recorded = 0
    errors_summary: Dict[str, int] = {}

    for item in items:
        pred_id = str(item.get("prediction_id") or f"{item.get('fixture_id')}-{item.get('market')}")
        prob = float(item.get("predicted_prob") or 0.65)
        odds = float(item.get("odds") or 1.5)
        actual = int(item.get("actual_outcome") if item.get("actual_outcome") is not None else -1)
        hg = item.get("home_goals")
        ag = item.get("away_goals")

        err = classify_prediction_error(prob, odds, actual, hg, ag)
        errors_summary[err["category"]] = errors_summary.get(err["category"], 0) + 1

        conn.execute(
            """
            INSERT OR REPLACE INTO settled_predictions (
                prediction_id, fixture_id, match_date, league, home_team, away_team,
                market, odds, predicted_prob, actual_outcome, home_goals, away_goals,
                error_category, error_note, model_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                pred_id,
                str(item.get("fixture_id") or ""),
                str(item.get("match_date") or datetime.now(timezone.utc).strftime("%Y-%m-%d")),
                str(item.get("league") or "Global"),
                str(item.get("home_team") or ""),
                str(item.get("away_team") or ""),
                str(item.get("market") or ""),
                odds,
                prob,
                actual,
                int(hg) if hg is not None else None,
                int(ag) if ag is not None else None,
                err["category"],
                err["note"],
                str(item.get("model_version") or "ofi-v1"),
            ),
        )

        # Feed valid finished scorelines back into the historical warehouse for batch Elo/ML updates
        if hg is not None and ag is not None and item.get("home_team") and item.get("away_team"):
            m_date = str(item.get("match_date") or datetime.now(timezone.utc).strftime("%Y-%m-%d"))[:10]
            div_code = str(item.get("division_code") or item.get("league") or "LIVE")[:24]
            conn.execute(
                """
                INSERT OR IGNORE INTO matches (
                    match_date, country, league, division_code, home_team, away_team,
                    fthg, ftag, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ofi-settled-feedback')
                """,
                (
                    m_date,
                    str(item.get("country") or "International"),
                    str(item.get("league") or "Global"),
                    div_code,
                    str(item.get("home_team")),
                    str(item.get("away_team")),
                    int(hg),
                    int(ag),
                ),
            )

        recorded += 1

    conn.commit()
    total_settled = conn.execute("SELECT COUNT(*) FROM settled_predictions WHERE actual_outcome IN (0, 1)").fetchone()[0]
    wins = conn.execute("SELECT COUNT(*) FROM settled_predictions WHERE actual_outcome = 1").fetchone()[0]
    conn.close()

    return {
        "recorded": recorded,
        "errors_breakdown": errors_summary,
        "cumulative_settled": total_settled,
        "cumulative_win_rate": round(wins / total_settled, 4) if total_settled > 0 else None,
    }


# Verified cutoff dates for legacy champion bundles that did not store `train_end_date`.
# Verified from Step 1 backup DB: `ofi-v1.202612070221` trained 1X2/O-U/BTTS through
# 2025-01-25 and `ht_o05` through 2025-10-17; matches strictly after 2025-10-17 are
# unseen by every head.
LEGACY_CHAMPION_TRAIN_END_DATES: Dict[str, str] = {
    "ofi-v1.202612070221": "2025-10-17",
}


def get_champion_train_end_date(champion_bundle: Dict[str, Any]) -> Tuple[Optional[str], bool]:
    """Return `(train_end_date, is_legacy_recorded)` for a champion bundle."""
    explicit = champion_bundle.get("train_end_date") or (champion_bundle.get("metrics") or {}).get("train_end_date")
    if explicit:
        return str(explicit)[:10], False
    ver = str(champion_bundle.get("version") or "").strip()
    if ver in LEGACY_CHAMPION_TRAIN_END_DATES:
        return LEGACY_CHAMPION_TRAIN_END_DATES[ver], True
    return None, False


def check_champion_test_overlap(
    champion_bundle: Dict[str, Any],
    test_start_date: str,
) -> Dict[str, Any]:
    """
    Verify that the current champion did not train on any match in the holdout
    test set (`match_date >= test_start_date`).
    """
    train_end, is_legacy_recorded = get_champion_train_end_date(champion_bundle)
    if train_end:
        train_end_str = str(train_end)[:10]
        overlaps = train_end_str >= str(test_start_date)[:10]
        return {
            "cutoff_recorded": True,
            "is_legacy_cutoff": is_legacy_recorded,
            "champion_train_end_date": train_end_str,
            "trained_on_test_set": overlaps,
            "note": (
                f"Champion trained through {train_end_str}, which overlaps test set starting {test_start_date}."
                if overlaps
                else f"Champion trained through {train_end_str}, strictly before test set starting {test_start_date}."
            ),
        }

    # Unknown legacy champion bundle without any recorded cutoff
    trained_at = str(champion_bundle.get("trained_at") or "")[:10]
    possible_overlap = bool(trained_at and trained_at >= str(test_start_date)[:10])
    return {
        "cutoff_recorded": False,
        "is_legacy_cutoff": False,
        "champion_train_end_date": None,
        "champion_trained_at": trained_at or None,
        "trained_on_test_set": possible_overlap,
        "note": (
            f"Legacy champion ({champion_bundle.get('version', 'unknown')}) has no recorded train_end_date "
            f"and was trained on {trained_at}, so test matches starting {test_start_date} may have been seen during training."
            if possible_overlap
            else f"Legacy champion ({champion_bundle.get('version', 'unknown')}) was trained on {trained_at}, strictly before test set starting {test_start_date}."
        ),
    }


def should_promote_candidate(
    champion_eval: Dict[str, Any],
    candidate_eval: Dict[str, Any],
    eps: float = 1e-12,
) -> Tuple[bool, str]:
    """
    Strict promotion gate (zero regression tolerance):
    - Log loss is no worse:  candidate_logloss <= champion_logloss
    - Brier is no worse:     candidate_brier   <= champion_brier
    - At least one improves: candidate_logloss < champion_logloss OR candidate_brier < champion_brier
    - Calibration is no worse: candidate_ece   <= champion_ece
    """
    c_ll = float(champion_eval["logloss_1x2"])
    n_ll = float(candidate_eval["logloss_1x2"])
    c_br = float(champion_eval["brier_1x2"])
    n_br = float(candidate_eval["brier_1x2"])
    c_ece = float(champion_eval["ece_1x2"])
    n_ece = float(candidate_eval["ece_1x2"])

    if n_ll > c_ll + eps:
        return False, f"Rejected: logloss_1x2 worsened ({n_ll:.5f} > {c_ll:.5f})."
    if n_br > c_br + eps:
        return False, f"Rejected: brier_1x2 worsened ({n_br:.5f} > {c_br:.5f})."
    if n_ece > c_ece + eps:
        return False, f"Rejected: calibration ece_1x2 worsened ({n_ece:.5f} > {c_ece:.5f})."

    ll_improved = n_ll < c_ll - eps
    br_improved = n_br < c_br - eps
    if not (ll_improved or br_improved):
        return False, (
            f"Rejected: neither logloss_1x2 ({n_ll:.5f} vs {c_ll:.5f}) "
            f"nor brier_1x2 ({n_br:.5f} vs {c_br:.5f}) improved."
        )

    return True, (
        f"Approved: logloss_1x2 {c_ll:.5f} -> {n_ll:.5f}, "
        f"brier_1x2 {c_br:.5f} -> {n_br:.5f}, "
        f"ece_1x2 {c_ece:.5f} -> {n_ece:.5f}."
    )


def retrain_champion_if_improved(
    test_start_date: Optional[str] = None,
    version: Optional[str] = None,
    promote: bool = True,
    db_path: Path = DB_PATH,
    champion_pkl_path: Path = CHAMPION_PKL,
    node_export_path: Path = NODE_EXPORT_PATH,
    candidates_dir: Path = CANDIDATES_DIR,
    min_samples: int = 300,
) -> Dict[str, Any]:
    """
    Train a candidate into `candidates_dir/<version>/`, evaluate both the existing
    champion and the new candidate on the exact same unseen later-match holdout
    set, and promote ONLY if the strict gate passes (and `promote=True`).

    Any exception during training or evaluation leaves the existing champion
    (`.pkl`, `.json`, and `model_registry.is_champion`) untouched.
    """
    matches = load_matches_chronological(db_path=db_path)
    X, labels, match_dates, _ = build_chronological_dataset(matches)
    if len(X) < min_samples:
        raise RuntimeError(f"Insufficient samples for retrain gate: {len(X)}")

    champ_path = Path(champion_pkl_path)
    existing_champion_bundle: Optional[Dict[str, Any]] = None
    max_train_date: Optional[str] = None
    effective_test_start = test_start_date

    if champ_path.exists():
        with open(champ_path, "rb") as f:
            existing_champion_bundle = pickle.load(f)
        champ_train_end, is_legacy_cutoff = get_champion_train_end_date(existing_champion_bundle)
        if is_legacy_cutoff and champ_train_end:
            # When comparing against the legacy champion, candidate MUST train ONLY up to
            # the legacy champion's train_end_date and be tested strictly after it.
            max_train_date = champ_train_end
            if not effective_test_start:
                # First calendar day strictly after champ_train_end
                from datetime import date as _date, timedelta as _timedelta
                effective_test_start = (_date.fromisoformat(champ_train_end) + _timedelta(days=1)).isoformat()

    (
        _train_mask,
        test_mask,
        train_start_date,
        train_end_date,
        resolved_test_start,
        test_end_date,
    ) = resolve_chronological_split(
        match_dates,
        test_start_date=effective_test_start,
        max_train_date=max_train_date,
    )

    X_test = X[test_mask]
    labels_test = {k: v[test_mask] for k, v in labels.items()}

    # Train candidate ONLY into candidate folder (never touches champion)
    cand_info = run_training(
        sync_first=False,
        version=version,
        test_start_date=resolved_test_start,
        max_train_date=max_train_date,
        db_path=db_path,
        candidates_dir=candidates_dir,
        min_samples=min_samples,
    )
    candidate_dir = Path(cand_info["candidate_dir"])
    with open(candidate_dir / "candidate.pkl", "rb") as f:
        candidate_bundle = pickle.load(f)

    candidate_eval = evaluate_bundle_on_dataset(candidate_bundle, X_test, labels_test)

    if existing_champion_bundle is None:
        promoted = False
        reason = "No existing champion found."
        if promote:
            promote_candidate(
                candidate_dir=candidate_dir,
                db_path=db_path,
                champion_pkl_path=champ_path,
                node_export_path=node_export_path,
            )
            promoted = True
            reason = "No existing champion found; promoted initial candidate."
        return {
            "retrained": True,
            "promoted": promoted,
            "reason": reason,
            "candidate_dir": str(candidate_dir),
            "split": {
                "train_start_date": train_start_date,
                "train_end_date": train_end_date,
                "test_start_date": resolved_test_start,
                "test_end_date": test_end_date,
                "holdout_samples": int(len(X_test)),
            },
            "champion_overlap": None,
            "champion_eval": None,
            "candidate_eval": candidate_eval,
            "new_metrics": cand_info,
        }

    champion_bundle = existing_champion_bundle
    overlap_check = check_champion_test_overlap(champion_bundle, resolved_test_start)
    champion_eval = evaluate_bundle_on_dataset(champion_bundle, X_test, labels_test)

    if overlap_check["trained_on_test_set"]:
        return {
            "retrained": True,
            "promoted": False,
            "reason": f"Blocked promotion: {overlap_check['note']}",
            "candidate_dir": str(candidate_dir),
            "split": {
                "train_start_date": train_start_date,
                "train_end_date": train_end_date,
                "test_start_date": resolved_test_start,
                "test_end_date": test_end_date,
                "holdout_samples": int(len(X_test)),
            },
            "champion_overlap": overlap_check,
            "champion_eval": champion_eval,
            "candidate_eval": candidate_eval,
            "new_metrics": cand_info,
        }

    gate_passed, reason = should_promote_candidate(champion_eval, candidate_eval)
    promoted = False
    if gate_passed and promote:
        promote_candidate(
            candidate_dir=candidate_dir,
            db_path=db_path,
            champion_pkl_path=champ_path,
            node_export_path=node_export_path,
        )
        promoted = True

    return {
        "retrained": True,
        "promoted": promoted,
        "gate_passed": gate_passed,
        "reason": reason,
        "candidate_dir": str(candidate_dir),
        "split": {
            "train_start_date": train_start_date,
            "train_end_date": train_end_date,
            "test_start_date": resolved_test_start,
            "test_end_date": test_end_date,
            "holdout_samples": int(len(X_test)),
        },
        "champion_overlap": overlap_check,
        "champion_eval": champion_eval,
        "candidate_eval": candidate_eval,
        "new_metrics": cand_info,
    }
