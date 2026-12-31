"""Python/Node parity tests for pre-match fatigue features (rest days & 14-day congestion)."""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

from ofi_ml.features import (
    ChronologicalStateTracker,
    compute_matches_in_window,
    compute_rest_days,
    extract_fatigue_vector,
)

REPO_ROOT = Path(__file__).resolve().parent.parent.parent


class TestFatigueFeatureParity(unittest.TestCase):
    def test_matches_in_14d_strictly_pre_match_and_bounded(self) -> None:
        # Reference match_date: 2026-12-20
        dates = [
            "2026-12-05",  # 15 days before -> excluded
            "2026-12-06",  # 14 days before -> INCLUDED
            "2026-12-10",  # 10 days before -> INCLUDED
            "2026-12-17",  # 3 days before  -> INCLUDED
            "2026-12-20",  # same day (0d)  -> excluded (no same-day/post-kickoff leak)
            "2026-12-24",  # future (-4d)   -> excluded
        ]
        self.assertEqual(compute_matches_in_window(dates, "2026-12-20", 14), 3.0)
        self.assertEqual(compute_rest_days("2026-12-17", "2026-12-20"), 3.0)
        self.assertEqual(compute_rest_days("2026-12-19", "2026-12-20"), 2.0)   # clamped min 2
        self.assertEqual(compute_rest_days("2026-11-01", "2026-12-20"), 14.0)  # clamped max 14

    def test_python_node_fatigue_parity_across_scenarios(self) -> None:
        cases = [
            (
                {"last_date": "2026-12-17", "recent_dates": ["2026-12-06", "2026-12-10", "2026-12-14", "2026-12-17"]},
                {"last_date": "2026-12-13", "recent_dates": ["2026-12-01", "2026-12-13"]},
                "2026-12-20",
            ),
            (
                {"last_date": "2026-12-10", "recent_dates": ["2026-12-10"]},
                {"last_date": "2026-12-18", "recent_dates": ["2026-12-08", "2026-12-12", "2026-12-15", "2026-12-18"]},
                "2026-12-20",
            ),
            (
                {"last_date": "", "recent_dates": []},
                None,
                "2026-12-20",
            ),
            (
                # Boundary test: 15d excluded, 14d included, same-day & future excluded
                {"last_date": "2026-12-19", "recent_dates": ["2026-12-05", "2026-12-06", "2026-12-19", "2026-12-20", "2026-12-25"]},
                {"last_date": "2026-11-20", "recent_dates": ["2026-11-20"]},
                "2026-12-20",
            ),
        ]

        node_script = """
import { extractFatigueVector } from './api/_lib/ofi-runtime.js';
const cases = JSON.parse(process.argv[1]);
const out = cases.map(([hc, ac, dt]) => extractFatigueVector(hc, ac, dt));
console.log(JSON.stringify(out));
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, json.dumps(cases)],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        node_out = json.loads(proc.stdout)

        for idx, (hc, ac, dt) in enumerate(cases):
            py_f = extract_fatigue_vector(hc, ac, dt)
            nd_f = node_out[idx]
            self.assertAlmostEqual(py_f["home_rest_days"], nd_f["homeRestDays"], places=6)
            self.assertAlmostEqual(py_f["away_rest_days"], nd_f["awayRestDays"], places=6)
            self.assertAlmostEqual(py_f["rest_diff"], nd_f["restDiff"], places=6)
            self.assertAlmostEqual(py_f["home_matches_14d"], nd_f["homeMatches14d"], places=6)
            self.assertAlmostEqual(py_f["away_matches_14d"], nd_f["awayMatches14d"], places=6)
            self.assertAlmostEqual(py_f["matches_14d_diff"], nd_f["matches14dDiff"], places=6)

    def test_tracker_exports_recent_dates_into_club_profiles(self) -> None:
        tracker = ChronologicalStateTracker()
        sample_matches = [
            {"match_date": "2026-12-01", "division_code": "E0", "home_team": "Arsenal", "away_team": "Chelsea", "fthg": 2, "ftag": 1},
            {"match_date": "2026-12-08", "division_code": "E0", "home_team": "Arsenal", "away_team": "Everton", "fthg": 1, "ftag": 0},
            {"match_date": "2026-12-12", "division_code": "E0", "home_team": "Chelsea", "away_team": "Arsenal", "fthg": 1, "ftag": 1},
            {"match_date": "2026-12-16", "division_code": "E0", "home_team": "Arsenal", "away_team": "Fulham", "fthg": 3, "ftag": 0},
        ]
        for m in sample_matches:
            tracker.update_post_match(m)
        profiles = tracker.export_club_profiles(min_matches=4)
        self.assertIn("arsenal", profiles)
        self.assertEqual(
            profiles["arsenal"]["recent_dates"],
            ["2026-12-01", "2026-12-08", "2026-12-12", "2026-12-16"],
        )


if __name__ == "__main__":
    unittest.main()
