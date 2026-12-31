"""Tests for weekly & monthly GitHub Actions continuous learning pipelines."""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

import numpy as np

from ofi_ml.data_loader import init_db
from ofi_ml.run_monthly_retrain import run_monthly_retrain
from ofi_ml.run_weekly_pipeline import run_weekly_pipeline
from ofi_ml.train import run_training


def _seed_synthetic_warehouse(db_path: Path, n_matches: int = 450) -> None:
    conn = init_db(db_path)
    teams = [f"Team_{i}" for i in range(12)]
    strength = {f"Team_{i}": (i - 5.5) * 0.24 for i in range(12)}
    rng = np.random.default_rng(77)
    start = date(2024, 1, 1)
    rows = []
    for idx in range(n_matches):
        m_date = (start + timedelta(days=idx)).isoformat()
        hi = idx % 12
        ai = (idx * 5 + 1) % 12
        if hi == ai:
            ai = (ai + 1) % 12
        h, a = teams[hi], teams[ai]
        lam_h = max(0.35, 1.45 + strength[h] - 0.5 * strength[a])
        lam_a = max(0.25, 1.15 + strength[a] - 0.5 * strength[h])
        hg = int(rng.poisson(lam_h))
        ag = int(rng.poisson(lam_a))
        hthg = int(min(hg, rng.binomial(hg, 0.45))) if hg > 0 else 0
        htag = int(min(ag, rng.binomial(ag, 0.45))) if ag > 0 else 0
        rows.append((m_date, "Testland", "Test League", "E0", h, a, hg, ag, hthg, htag, "test"))
    conn.executemany(
        "INSERT OR IGNORE INTO matches (match_date, country, league, division_code, home_team, away_team, fthg, ftag, hthg, htag, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    conn.commit()
    conn.close()


class TestContinuousWorkflows(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db_path = self.root / "warehouse.db"
        self.reports_dir = self.root / "reports"
        self.candidates_dir = self.root / "candidates"
        self.profiles_path = self.root / "ofi_live_profiles.json"
        self.weights_path = self.root / "ofi_model_weights.json"
        self.state_path = self.root / "live_model_state.json"
        _seed_synthetic_warehouse(self.db_path, n_matches=450)

        # Train an initial live weights JSON up to 2024-11-01
        cand = run_training(
            sync_first=False,
            version="live-v1",
            test_start_date="2024-11-02",
            max_train_date="2024-11-01",
            db_path=self.db_path,
            candidates_dir=self.candidates_dir,
            min_samples=100,
        )
        self.weights_path.write_text(Path(cand["candidate_node_weights"]).read_text(encoding="utf-8"), encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_weekly_pipeline_refreshes_profiles_and_writes_reports(self) -> None:
        rep = run_weekly_pipeline(
            skip_download=True,
            db_path=self.db_path,
            profiles_output_path=self.profiles_path,
            reports_dir=self.reports_dir,
        )
        self.assertEqual(rep["status"], "ok")
        self.assertTrue(self.profiles_path.exists())
        self.assertTrue((self.reports_dir / "weekly_report.json").exists())
        self.assertTrue((self.reports_dir / "weekly_report.md").exists())
        self.assertEqual(rep["warehouse"]["total_matches"], 450)

    def test_monthly_gate_waits_when_live_model_overlaps_8_week_window(self) -> None:
        # Warehouse ends 2025-03-25; 8-week test window starts ~2025-01-28.
        # Live cutoff 2025-02-15 overlaps -> must WAIT without promoting!
        self.state_path.write_text(
            json.dumps({"version": "live-v1", "train_end_date": "2025-02-15"}),
            encoding="utf-8",
        )
        rep = run_monthly_retrain(
            skip_download=True,
            min_test_matches=20,
            db_path=self.db_path,
            live_state_path=self.state_path,
            live_weights_path=self.weights_path,
            live_profiles_path=self.profiles_path,
            candidates_dir=self.candidates_dir,
            reports_dir=self.reports_dir,
            min_train_samples=100,
        )
        self.assertEqual(rep["status"], "waiting_for_unseen_window")
        self.assertFalse(rep["promoted"])

    def test_monthly_gate_waits_when_too_few_unseen_matches(self) -> None:
        self.state_path.write_text(
            json.dumps({"version": "live-v1", "train_end_date": "2024-11-01"}),
            encoding="utf-8",
        )
        rep = run_monthly_retrain(
            skip_download=True,
            min_test_matches=500,  # synthetic DB only has ~57 matches in 8 weeks
            db_path=self.db_path,
            live_state_path=self.state_path,
            live_weights_path=self.weights_path,
            live_profiles_path=self.profiles_path,
            candidates_dir=self.candidates_dir,
            reports_dir=self.reports_dir,
            min_train_samples=100,
        )
        self.assertEqual(rep["status"], "waiting_for_more_matches")
        self.assertFalse(rep["promoted"])

    def test_monthly_gate_compares_unseen_8_weeks_and_writes_report(self) -> None:
        self.state_path.write_text(
            json.dumps({"version": "live-v1", "train_end_date": "2024-11-01"}),
            encoding="utf-8",
        )
        rep = run_monthly_retrain(
            skip_download=True,
            min_test_matches=20,
            db_path=self.db_path,
            live_state_path=self.state_path,
            live_weights_path=self.weights_path,
            live_profiles_path=self.profiles_path,
            candidates_dir=self.candidates_dir,
            reports_dir=self.reports_dir,
            min_train_samples=100,
        )
        self.assertIn(rep["status"], ("promoted", "kept_live"))
        self.assertIn("live_metrics", rep)
        self.assertIn("candidate_metrics", rep)
        self.assertTrue((self.reports_dir / "monthly_retrain_report.json").exists())
        self.assertTrue((self.reports_dir / "monthly_retrain_report.md").exists())


    def test_weekly_pipeline_reads_ofi_prediction_settlements_collection(self) -> None:
        from ofi_ml.run_weekly_pipeline import (
            PREDICTIONS_COLLECTION,
            SETTLEMENTS_COLLECTION,
            collect_settled_prediction_accuracy,
        )

        class _FakeDoc:
            def __init__(self, data):
                self._data = data

            def to_dict(self):
                return self._data

        class _FakeQuery:
            def __init__(self, docs):
                self._docs = docs

            def limit(self, _n):
                return self

            def stream(self):
                return iter(self._docs)

        class _FakeDB:
            def __init__(self):
                self.queried = []

            def collection(self, name):
                self.queried.append(name)
                if name == PREDICTIONS_COLLECTION:
                    return _FakeQuery([_FakeDoc({"id": i}) for i in range(6)])
                if name == SETTLEMENTS_COLLECTION:
                    return _FakeQuery([
                        _FakeDoc({"status": "won", "brierScore": 0.12, "logLoss": 0.35}),
                        _FakeDoc({"status": "won", "brierScore": 0.08, "logLoss": 0.25}),
                        _FakeDoc({"status": "lost", "brierScore": 0.40, "logLoss": 0.90}),
                        _FakeDoc({"status": "half_won"}),
                        _FakeDoc({"status": "half_lost"}),
                        _FakeDoc({"status": "draw_refund"}),
                    ])
                return _FakeQuery([])

        fake_db = _FakeDB()
        summary = collect_settled_prediction_accuracy(firestore_client=fake_db)
        self.assertTrue(summary["available"])
        self.assertIn("ofi_predictions", fake_db.queried)
        self.assertIn("ofi_prediction_settlements", fake_db.queried)
        self.assertNotIn("prediction_settlements", fake_db.queried)
        self.assertEqual(summary["logged_predictions_count"], 6)
        self.assertEqual(summary["settled_count"], 6)
        self.assertEqual(summary["won"], 2)
        self.assertEqual(summary["lost"], 1)
        self.assertEqual(summary["half_won"], 1)
        self.assertEqual(summary["half_lost"], 1)
        self.assertEqual(summary["void"], 1)
        self.assertAlmostEqual(summary["hit_rate"], 0.6667, places=4)
        self.assertAlmostEqual(summary["avg_brier"], 0.2, places=5)
        self.assertAlmostEqual(summary["avg_log_loss"], 0.5, places=5)


if __name__ == "__main__":
    unittest.main()

