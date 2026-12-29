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


def collect_settled_prediction_accuracy() -> Dict[str, Any]:
    """Optional Firestore settled-prediction accuracy summary (graceful no-op without credentials)."""
    raw_sa = (os.getenv("FIREBASE_SERVICE_ACCOUNT") or "").strip()
    if not raw_sa:
        return {
            "available": False,
            "reason": "FIREBASE_SERVICE_ACCOUNT not configured",
            "settled_count": 0,
            "won": 0,
            "lost": 0,
            "void": 0,
            "hit_rate": None,
        }
    try:
        import firebase_admin
        from firebase_admin import credentials, firestore

        if not firebase_admin._apps:
            sa_dict = json.loads(raw_sa)
            firebase_admin.initialize_app(credentials.Certificate(sa_dict))
        db = firestore.client()
        docs = list(db.collection("prediction_settlements").limit(1000).stream())
        won = lost = void = 0
        for d in docs:
            st = str((d.to_dict() or {}).get("status") or "").lower()
            if st == "won":
                won += 1
            elif st == "lost":
                lost += 1
            elif st in ("void", "refund", "postponed"):
                void += 1
        decided = won + lost
        return {
            "available": True,
            "settled_count": len(docs),
            "won": won,
            "lost": lost,
            "void": void,
            "hit_rate": round(won / decided, 4) if decided > 0 else None,
        }
    except Exception as exc:
        return {
            "available": False,
            "reason": str(exc)[:200],
            "settled_count": 0,
            "won": 0,
            "lost": 0,
            "void": 0,
            "hit_rate": None,
        }


def run_weekly_pipeline(
    skip_download: bool = False,
    db_path: Path = DB_PATH,
    profiles_output_path: Path = LIVE_PROFILES_PATH,
    reports_dir: Path = REPORTS_DIR,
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

    settled = collect_settled_prediction_accuracy()
    report = {
        "run_at": now_iso,
        "status": "ok",
        "warehouse": sync_result.get("after_summary"),
        "sync_stats": sync_result.get("sync_stats"),
        "live_profiles": sync_result.get("live_profiles"),
        "settled_accuracy": settled,
    }

    (reports_dir / "weekly_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    md_lines = [
        "# OFI Weekly Data & Accuracy Report",
        f"- **Run at:** {now_iso}",
        f"- **Matches in warehouse:** {report['warehouse']['total_matches']} across {report['warehouse']['leagues_count']} leagues",
        f"- **Date range:** {report['warehouse']['min_date']} to {report['warehouse']['max_date']}",
        f"- **Live clubs refreshed:** {report['live_profiles']['clubs_count']} (newest match: {report['live_profiles']['newest_match_date']})",
        f"- **Settled predictions:** {settled['settled_count']} (Won: {settled['won']}, Lost: {settled['lost']}, Void: {settled['void']}, Hit rate: {settled['hit_rate'] if settled['hit_rate'] is not None else 'N/A'})",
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
