"""Tests for OFI football-data.co.uk data loader & cleaning (Item 15)."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from ofi_ml.data_loader import (
    EUROPEAN_DIVISIONS,
    EUROPEAN_SEASONS,
    _ingest_csv_text,
    deduplicate_and_standardize_db,
    format_season_label,
    get_warehouse_report,
    init_db,
    standardize_team_name,
)
from ofi_ml.features import FEATURE_NAMES, ChronologicalStateTracker


class TestDataLoader(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "test_warehouse.db"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_season_2627_and_missing_divisions_configured(self) -> None:
        self.assertIn("2627", EUROPEAN_SEASONS)
        for div in ("E3", "EC", "SC1", "SC2", "SC3"):
            self.assertIn(div, EUROPEAN_DIVISIONS)

    def test_zero_values_preserved_and_blank_values_remain_null(self) -> None:
        csv_text = (
            "Div,Date,HomeTeam,AwayTeam,FTHG,FTAG,HTHG,HTAG,HS,AS,HST,AST,HC,AC,HY,AY,HR,AR,"
            "AvgH,AvgD,AvgA,Avg>2.5,Avg<2.5,AvgCH,AvgCD,AvgCA,AvgC>2.5,AvgC<2.5\n"
            "E0,15/08/2026,Man United,Man City,0,0,0,0,0,12,0,4,0,7,0,2,0,0,"
            "2.80,3.40,2.50,1.85,1.95,2.70,3.35,2.60,1.80,2.00\n"
            "E0,16/08/2026,Arsenal,Chelsea,2,1,1,0,,,5,3,6,,1,,0,0,"
            "2.10,3.30,3.50,,,2.05,3.35,3.60,,\n"
        )
        conn = init_db(self.db_path)
        _ingest_csv_text(conn, csv_text, "England", "Premier League", "E0", "football-data:2627/E0", default_season="2627")
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT * FROM matches ORDER BY match_date ASC").fetchall()
        conn.close()

        self.assertEqual(len(rows), 2)
        r0 = dict(rows[0])
        # Standardized team names + season
        self.assertEqual(r0["home_team"], "Manchester United")
        self.assertEqual(r0["away_team"], "Manchester City")
        self.assertEqual(r0["season"], "2026-27")
        # Zero values MUST be preserved as 0.0, NEVER NULL
        self.assertEqual(r0["hs"], 0.0)
        self.assertEqual(r0["hst"], 0.0)
        self.assertEqual(r0["hc"], 0.0)
        self.assertEqual(r0["hy"], 0.0)
        self.assertEqual(r0["hr"], 0.0)
        self.assertEqual(r0["ar"], 0.0)
        # Opening and closing odds stored separately
        self.assertEqual(r0["open_odds_h"], 2.8)
        self.assertEqual(r0["close_odds_h"], 2.7)
        self.assertEqual(r0["open_odds_o25"], 1.85)
        self.assertEqual(r0["close_odds_o25"], 1.8)

        r1 = dict(rows[1])
        # Blank cells MUST stay NULL (no guessing!)
        self.assertIsNone(r1["hs"])
        self.assertIsNone(r1["as_"])
        self.assertIsNone(r1["ac"])
        self.assertIsNone(r1["ay"])
        self.assertIsNone(r1["open_odds_o25"])
        self.assertIsNone(r1["close_odds_o25"])

    def test_global_new_csv_keeps_closing_odds_separate_from_opening_odds(self) -> None:
        csv_text = (
            "Country,League,Season,Date,Time,Home,Away,HG,AG,Res,PSCH,PSCD,PSCA,AvgCH,AvgCD,AvgCA\n"
            "Brazil,Serie A,2026,20/08/2026,20:00,Flamengo,Palmeiras,2,1,H,2.15,3.20,3.40,2.12,3.25,3.45\n"
        )
        conn = init_db(self.db_path)
        _ingest_csv_text(conn, csv_text, "Brazil", "Serie A", "BRA", "football-data:new/BRA")
        conn.row_factory = sqlite3.Row
        r = dict(conn.execute("SELECT * FROM matches").fetchone())
        conn.close()

        self.assertEqual(r["season"], "2026")
        self.assertIsNone(r["open_odds_h"])
        self.assertIsNone(r["odds_h"])
        self.assertEqual(r["close_odds_h"], 2.12)
        self.assertEqual(r["close_odds_d"], 3.25)
        self.assertEqual(r["close_odds_a"], 3.45)

    def test_team_standardization_and_deduplication(self) -> None:
        self.assertEqual(standardize_team_name("Man United"), "Manchester United")
        self.assertEqual(standardize_team_name("Atlético  Madrid"), "Atletico Madrid")
        self.assertEqual(format_season_label("2627"), "2026-27")

        conn = init_db(self.db_path)
        conn.execute(
            "INSERT INTO matches (match_date, country, league, division_code, home_team, away_team, fthg, ftag, source) "
            "VALUES ('2026-08-20', 'England', 'Premier League', 'E0', 'Man United', 'Man City', 1, 1, 'old')"
        )
        conn.execute(
            "INSERT INTO matches (match_date, country, league, division_code, home_team, away_team, fthg, ftag, source) "
            "VALUES ('2026-08-20', 'England', 'Premier League', 'E0', 'Manchester United', 'Manchester City', 1, 1, 'new')"
        )
        conn.commit()
        stats = deduplicate_and_standardize_db(conn)
        cnt = conn.execute("SELECT COUNT(*) FROM matches").fetchone()[0]
        conn.close()
        self.assertEqual(stats["removed_dupes"], 1)
        self.assertEqual(cnt, 1)

    def test_closing_odds_never_enter_pre_match_features(self) -> None:
        for fname in FEATURE_NAMES:
            self.assertNotIn("close", fname.lower())
            self.assertNotIn("odds", fname.lower())

        # Updating tracker with different closing odds must produce identical features
        t1 = ChronologicalStateTracker()
        t2 = ChronologicalStateTracker()
        base_m = {
            "match_date": "2026-08-15",
            "division_code": "E0",
            "home_team": "Arsenal",
            "away_team": "Chelsea",
            "fthg": 2,
            "ftag": 1,
            "close_odds_h": 1.5,
        }
        t1.update_post_match(base_m)
        t2.update_post_match({**base_m, "close_odds_h": 9.9})
        v1, _ = t1.extract_pre_match_features("Arsenal", "Chelsea", "E0", "2026-08-22")
        v2, _ = t2.extract_pre_match_features("Arsenal", "Chelsea", "E0", "2026-08-22")
        self.assertEqual(v1, v2)

        # Report structure sanity check
        conn = init_db(self.db_path)
        conn.close()
        rep = get_warehouse_report(self.db_path)
        self.assertIn("total_matches", rep)
        self.assertIn("per_league", rep)


if __name__ == "__main__":
    unittest.main()
