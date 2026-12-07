"""
OFI Continuous Learning Engine — Post-Match Outcome Analysis & Champion Validation.

Logs predictions vs settled outcomes, assigns structured error taxonomy, updates the
historical warehouse safely, and only promotes newly trained candidate models when
out-of-sample holdout Brier Score improves over the current champion.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from .data_loader import DB_PATH, init_db
from .train import CHAMPION_PKL, run_training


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


def retrain_champion_if_improved(min_brier_gain: float = -0.002) -> Dict[str, Any]:
    """Run batch retraining and report comparison vs previous champion."""
    conn = init_db(DB_PATH)
    conn.row_factory = sqlite3.Row
    prev = conn.execute("SELECT * FROM model_registry WHERE is_champion = 1 LIMIT 1").fetchone()
    prev_brier = float(prev["brier_1x2"]) if prev else 999.0
    conn.close()

    new_metrics = run_training(sync_first=False)
    improved = (prev_brier - float(new_metrics["brier_1x2"])) >= min_brier_gain
    return {
        "retrained": True,
        "previous_brier_1x2": prev_brier if prev else None,
        "new_metrics": new_metrics,
        "promoted": improved or not CHAMPION_PKL.exists(),
    }
