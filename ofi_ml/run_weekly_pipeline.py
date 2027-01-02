"""
Weekly Continuous Learning Pipeline (GitHub Actions + manual CLI).

Steps:
1. Download latest football-data.co.uk results & rebuild SQLite warehouse.
2. Refresh live club/league profiles (`api/_lib/ofi_live_profiles.json`).
3. Summarize settled prediction accuracy (if Firestore credentials are configured).
4. Write reports (`ofi_ml/reports/weekly_report.json` and `.md`).
5. On failure, keep the live model untouched and alert on Telegram.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict

from .data_loader import BASE_DIR, DB_PATH
from .sync_weekly_data import run_weekly_sync
from .telegram_alert import send_telegram_alert
from .train import LIVE_PROFILES_PATH

REPORTS_DIR = BASE_DIR / "reports"


PREDICTIONS_COLLECTION = "ofi_predictions"
SETTLEMENTS_COLLECTION = "ofi_prediction_settlements"


def collect_settled_prediction_accuracy(firestore_client: Any = None) -> Dict[str, Any]:
    """Optional Firestore settled-prediction accuracy summary (graceful no-op without credentials)."""
    db = firestore_client
    if db is None:
        raw_sa = (os.getenv("FIREBASE_SERVICE_ACCOUNT") or "").strip()
        if not raw_sa:
            return {
                "available": False,
                "reason": "FIREBASE_SERVICE_ACCOUNT not configured",
                "predictions_collection": PREDICTIONS_COLLECTION,
                "settlements_collection": SETTLEMENTS_COLLECTION,
                "logged_predictions_count": 0,
                "settled_count": 0,
                "won": 0,
                "lost": 0,
                "half_won": 0,
                "half_lost": 0,
                "void": 0,
                "hit_rate": None,
                "avg_brier": None,
                "avg_log_loss": None,
            }
        try:
            import firebase_admin
            from firebase_admin import credentials, firestore

            if not firebase_admin._apps:
                sa_dict = json.loads(raw_sa)
                firebase_admin.initialize_app(credentials.Certificate(sa_dict))
            db = firestore.client()
        except Exception as exc:
            return {
                "available": False,
                "reason": str(exc)[:200],
                "predictions_collection": PREDICTIONS_COLLECTION,
                "settlements_collection": SETTLEMENTS_COLLECTION,
                "logged_predictions_count": 0,
                "settled_count": 0,
                "won": 0,
                "lost": 0,
                "half_won": 0,
                "half_lost": 0,
                "void": 0,
                "hit_rate": None,
                "avg_brier": None,
                "avg_log_loss": None,
            }

    try:
        pred_docs = list(db.collection(PREDICTIONS_COLLECTION).limit(2000).stream())
        docs = list(db.collection(SETTLEMENTS_COLLECTION).limit(2000).stream())
        won = lost = half_won = half_lost = void = 0
        briers = []
        lls = []
        for d in docs:
            row = d.to_dict() or {}
            st = str(row.get("status") or "").lower()
            if st == "won":
                won += 1
            elif st == "lost":
                lost += 1
            elif st == "half_won":
                half_won += 1
            elif st == "half_lost":
                half_lost += 1
            elif st in ("void", "refund", "draw_refund", "postponed"):
                void += 1
            brier = row.get("brierScore")
            ll = row.get("logLoss")
            if isinstance(brier, (int, float)):
                briers.append(float(brier))
            if isinstance(ll, (int, float)):
                lls.append(float(ll))
        decided = won + lost
        return {
            "available": True,
            "predictions_collection": PREDICTIONS_COLLECTION,
            "settlements_collection": SETTLEMENTS_COLLECTION,
            "logged_predictions_count": len(pred_docs),
            "settled_count": len(docs),
            "won": won,
            "lost": lost,
            "half_won": half_won,
            "half_lost": half_lost,
            "void": void,
            "hit_rate": round(won / decided, 4) if decided > 0 else None,
            "avg_brier": round(sum(briers) / len(briers), 5) if briers else None,
            "avg_log_loss": round(sum(lls) / len(lls), 5) if lls else None,
        }
    except Exception as exc:
        return {
            "available": False,
            "reason": str(exc)[:200],
            "predictions_collection": PREDICTIONS_COLLECTION,
            "settlements_collection": SETTLEMENTS_COLLECTION,
            "logged_predictions_count": 0,
            "settled_count": 0,
            "won": 0,
            "lost": 0,
            "half_won": 0,
            "half_lost": 0,
            "void": 0,
            "hit_rate": None,
            "avg_brier": None,
            "avg_log_loss": None,
        }


def run_weekly_pipeline(
    skip_download: bool = False,
    db_path: Path = DB_PATH,
    profiles_output_path: Path = LIVE_PROFILES_PATH,
    reports_dir: Path = REPORTS_DIR,
    firestore_client: Any = None,
) -> Dict[str, Any]:
    reports_dir.mkdir(parents=True, exist_ok=True)
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    if skip_download:
        from .data_loader import get_warehouse_report
        from .sync_weekly_data import export_live_profiles

        profiles_info = export_live_profiles(db_path=db_path, output_path=profiles_output_path)
        after = get_warehouse_report(db_path)
        sync_result = {
            "sync_stats": {"skipped_download": True},
            "live_profiles": profiles_info,
            "after_summary": {
                "total_matches": after["total_matches"],
                "leagues_count": after["leagues_count"],
                "min_date": after["min_date"],
                "max_date": after["max_date"],
            },
        }
    else:
        sync_result = run_weekly_sync(
            backup=False,
            refresh_profiles=True,
            db_path=db_path,
            profiles_output_path=profiles_output_path,
        )

    from .build_adaptive_priors import build_adaptive_priors

    priors_info = None
    try:
        priors_res = build_adaptive_priors(db_path=db_path)
        priors_info = {
            "warehouse_matches": priors_res.get("warehouseMatches"),
            "buckets_count": len(priors_res.get("marketBuckets") or {}),
            "leagues_count": len(priors_res.get("leagues") or {}),
            "summary_bullets": priors_res.get("summaryBullets") or [],
        }
    except Exception as exc:
        priors_info = {"error": str(exc)[:200]}

    settled = collect_settled_prediction_accuracy(firestore_client=firestore_client)
    report = {
        "run_at": now_iso,
        "status": "ok",
        "warehouse": sync_result.get("after_summary"),
        "sync_stats": sync_result.get("sync_stats"),
        "live_profiles": sync_result.get("live_profiles"),
        "adaptive_priors": priors_info,
        "settled_accuracy": settled,
    }

    (reports_dir / "weekly_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    md_lines = [
        "# OFI Weekly Data & Accuracy Report",
        f"- **Run at:** {now_iso}",
        f"- **Matches in warehouse:** {report['warehouse']['total_matches']} across {report['warehouse']['leagues_count']} leagues",
        f"- **Date range:** {report['warehouse']['min_date']} to {report['warehouse']['max_date']}",
        f"- **Live clubs refreshed:** {report['live_profiles']['clubs_count']} (newest match: {report['live_profiles']['newest_match_date']})",
        f"- **Adaptive priors refreshed:** {priors_info.get('buckets_count', 0)} market buckets / {priors_info.get('leagues_count', 0)} leagues",
        f"- **Logged predictions (`{PREDICTIONS_COLLECTION}`):** {settled['logged_predictions_count']}",
        f"- **Settled predictions (`{SETTLEMENTS_COLLECTION}`):** {settled['settled_count']} (Won: {settled['won']}, Lost: {settled['lost']}, Half-Won: {settled['half_won']}, Half-Lost: {settled['half_lost']}, Void/Refund: {settled['void']}, Hit rate: {settled['hit_rate'] if settled['hit_rate'] is not None else 'N/A'})",
    ]
    (reports_dir / "weekly_report.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="Run OFI weekly data sync & accuracy report.")
    parser.add_argument("--skip-download", action="store_true", help="Skip downloading CSVs and only refresh profiles/report from existing DB.")
    args = parser.parse_args()
    try:
        report = run_weekly_pipeline(skip_download=args.skip_download)
        print(json.dumps(report, indent=2))
        return 0
    except Exception as exc:
        err_msg = f"⚠️ OFI Weekly Sync FAILED (live model untouched):\n{exc}"
        print(err_msg, file=sys.stderr)
        traceback.print_exc()
        send_telegram_alert(err_msg)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
