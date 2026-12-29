"""
Weekly rerunnable data download & cleaning script for Odds Factory (Item 15).

Usage:
    python -m ofi_ml.sync_weekly_data
    python -m ofi_ml.sync_weekly_data --backup
"""

from __future__ import annotations

import argparse
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path

from .data_loader import (
    BASE_DIR,
    DB_PATH,
    EUROPEAN_SEASONS,
    get_warehouse_report,
    sync_historical_warehouse,
)


def run_weekly_sync(backup: bool = False, db_path: Path = DB_PATH) -> dict:
    before = get_warehouse_report(db_path) if db_path.exists() else None

    backup_path = None
    if backup and db_path.exists():
        ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        backup_dir = BASE_DIR / "backups" / f"weekly_{ts}"
        backup_dir.mkdir(parents=True, exist_ok=True)
        backup_path = backup_dir / db_path.name
        shutil.copy2(db_path, backup_path)

    sync_stats = sync_historical_warehouse(
        seasons=EUROPEAN_SEASONS,
        include_global_new=True,
        db_path=db_path,
    )
    after = get_warehouse_report(db_path)

    return {
        "backup_path": str(backup_path) if backup_path else None,
        "sync_stats": sync_stats,
        "before_summary": {
            "total_matches": before["total_matches"],
            "leagues_count": before["leagues_count"],
            "min_date": before["min_date"],
            "max_date": before["max_date"],
        }
        if before
        else None,
        "after_summary": {
            "total_matches": after["total_matches"],
            "leagues_count": after["leagues_count"],
            "min_date": after["min_date"],
            "max_date": after["max_date"],
        },
        "per_league": after["per_league"],
        "per_season": after["per_season"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Download, clean, deduplicate, and report football-data.co.uk warehouse."
    )
    parser.add_argument(
        "--backup",
        action="store_true",
        help="Back up ofi_warehouse.db into ofi_ml/backups/ before syncing.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print full JSON report instead of summary table.",
    )
    args = parser.parse_args()

    result = run_weekly_sync(backup=args.backup)
    if args.json:
        print(json.dumps(result, indent=2))
        return

    b = result["before_summary"]
    a = result["after_summary"]
    print("=== OFI Weekly Data Sync Complete ===")
    if result["backup_path"]:
        print(f"Backup: {result['backup_path']}")
    if b:
        print(
            f"Before: {b['total_matches']} matches across {b['leagues_count']} leagues "
            f"({b['min_date']} -> {b['max_date']})"
        )
    print(
        f"After:  {a['total_matches']} matches across {a['leagues_count']} leagues "
        f"({a['min_date']} -> {a['max_date']})"
    )
    print(
        f"Sync:   files_ok={result['sync_stats']['files_ok']}, "
        f"files_failed={result['sync_stats']['files_failed_count']}, "
        f"upserted={result['sync_stats']['upserted']}, "
        f"cleanup={result['sync_stats']['cleanup']}"
    )
    print("\nDiv  | Matches | Newest     | HT%   | Shot% | Crn%  | Card% | Open% | Close%")
    print("-----+---------+------------+-------+-------+-------+-------+-------+-------")
    for lg in result["per_league"]:
        print(
            f"{lg['division_code']:<4} | {lg['matches']:>7} | {lg['max_date']:<10} | "
            f"{lg['ht_pct']:>5.1f} | {lg['shots_pct']:>5.1f} | {lg['corners_pct']:>5.1f} | "
            f"{lg['cards_pct']:>5.1f} | {lg['open_odds_pct']:>5.1f} | {lg['close_odds_pct']:>5.1f}"
        )


if __name__ == "__main__":
    main()
