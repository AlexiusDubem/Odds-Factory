"""Tests for the OFI safe candidate training and retrain promotion gate (Item 2)."""

from __future__ import annotations

import json
import pickle
import sqlite3
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest import mock

import numpy as np

from ofi_ml.continuous_learning import (
    check_champion_test_overlap,
    retrain_champion_if_improved,
    should_promote_candidate,
)
from ofi_ml.data_loader import init_db
from ofi_ml.train import promote_candidate, run_training


def _seed_synthetic_matches(db_path: Path, n_matches: int = 360) -> None:
    """Insert deterministic chronological matches across 12 teams over ~1 year."""
    conn = init_db(db_path)
    teams = [f"Team_{i}" for i in range(12)]
    strength = {f"Team_{i}": (i - 5.5) * 0.22 for i in range(12)}
    rng = np.random.default_rng(12345)
    start = date(2024, 1, 1)

    rows = []
    for idx in range(n_matches):
        m_date = (start + timedelta(days=idx)).isoformat()
        hi = idx % 12
        ai = (idx * 5 + 1) % 12
        if hi == ai:
            ai = (ai + 1) % 12
        h_team, a_team = teams[hi], teams[ai]
        lam_h = max(0.35, 1.45 + strength[h_team] - 0.5 * strength[a_team])
        lam_a = max(0.25, 1.15 + strength[a_team] - 0.5 * strength[h_team])
        hg = int(rng.poisson(lam_h))
        ag = int(rng.poisson(lam_a))
        hthg = int(min(hg, rng.binomial(hg, 0.45))) if hg > 0 else 0
        htag = int(min(ag, rng.binomial(ag, 0.45))) if ag > 0 else 0
        rows.append(
            (
                m_date,
                "Testland",
                "Test League",
                "TST",
                h_team,
                a_team,
                hg,
                ag,
                hthg,
                htag,
                "synthetic-test",
            )
        )

    conn.executemany(
        """
        INSERT OR IGNORE INTO matches (
            match_date, country, league, division_code, home_team, away_team,
            fthg, ftag, hthg, htag, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        rows,
    )
    conn.commit()
    conn.close()


def _get_champion_row(db_path: Path):
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    rows = conn.execute("SELECT version, is_champion FROM model_registry WHERE is_champion = 1").fetchall()
    conn.close()
    return [dict(r) for r in rows]


class TestRetrainGate(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db_path = self.root / "warehouse.db"
        self.candidates_dir = self.root / "candidates"
        self.champion_pkl = self.root / "ofi_champion.pkl"
        self.node_weights = self.root / "ofi_model_weights.json"
        _seed_synthetic_matches(self.db_path, n_matches=360)

        # Create an initial baseline champion trained strictly before 2024-10-01
        init_res = run_training(
            sync_first=False,
            version="champ-v0",
            test_start_date="2024-10-01",
            db_path=self.db_path,
            candidates_dir=self.candidates_dir,
            min_samples=100,
        )
        promote_candidate(
            candidate_dir=Path(init_res["candidate_dir"]),
            db_path=self.db_path,
            champion_pkl_path=self.champion_pkl,
            node_export_path=self.node_weights,
        )
        self.orig_pkl_bytes = self.champion_pkl.read_bytes()
        self.orig_node_bytes = self.node_weights.read_bytes()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_training_writes_only_to_candidate_folder_and_leaves_champion_untouched(self) -> None:
        cand = run_training(
            sync_first=False,
            version="cand-v1",
            test_start_date="2024-10-01",
            db_path=self.db_path,
            candidates_dir=self.candidates_dir,
            min_samples=100,
        )
        self.assertFalse(cand["promoted"])
        c_dir = Path(cand["candidate_dir"])
        self.assertTrue((c_dir / "candidate.pkl").exists())
        self.assertTrue((c_dir / "ofi_model_weights.json").exists())
        self.assertTrue((c_dir / "metrics.json").exists())

        # Champion files and DB champion flag must be completely untouched
        self.assertEqual(self.champion_pkl.read_bytes(), self.orig_pkl_bytes)
        self.assertEqual(self.node_weights.read_bytes(), self.orig_node_bytes)
        champs = _get_champion_row(self.db_path)
        self.assertEqual(len(champs), 1)
        self.assertEqual(champs[0]["version"], "champ-v0")

    def test_strict_promotion_rules_no_regression_allowance(self) -> None:
        champ = {"logloss_1x2": 1.0000, "brier_1x2": 0.6000, "ece_1x2": 0.0300}

        # Tiny Brier regression (+0.001) that old -0.002 allowance would have promoted MUST fail
        ok, reason = should_promote_candidate(
            champ, {"logloss_1x2": 0.9900, "brier_1x2": 0.6010, "ece_1x2": 0.0250}
        )
        self.assertFalse(ok, reason)

        # Log loss regression MUST fail
        ok, _ = should_promote_candidate(
            champ, {"logloss_1x2": 1.0005, "brier_1x2": 0.5900, "ece_1x2": 0.0250}
        )
        self.assertFalse(ok)

        # Calibration regression MUST fail even if both log loss and Brier improve
        ok, _ = should_promote_candidate(
            champ, {"logloss_1x2": 0.9800, "brier_1x2": 0.5800, "ece_1x2": 0.0310}
        )
        self.assertFalse(ok)

        # Identical metrics (no improvement) MUST fail
        ok, _ = should_promote_candidate(champ, dict(champ))
        self.assertFalse(ok)

        # Improvement on log loss, tie on Brier, tie on ECE -> approve
        ok, _ = should_promote_candidate(
            champ, {"logloss_1x2": 0.9950, "brier_1x2": 0.6000, "ece_1x2": 0.0300}
        )
        self.assertTrue(ok)

    def test_worse_candidate_leaves_champion_unchanged(self) -> None:
        # Mock evaluate_bundle_on_dataset so candidate scores worse than champion
        def fake_eval(bundle, X_test, labels_test):
            if bundle["version"] == "champ-v0":
                return {"logloss_1x2": 1.0000, "brier_1x2": 0.6000, "ece_1x2": 0.0250, "acc_1x2": 0.50, "holdout_samples": len(X_test)}
            return {"logloss_1x2": 1.0150, "brier_1x2": 0.6080, "ece_1x2": 0.0300, "acc_1x2": 0.48, "holdout_samples": len(X_test)}

        with mock.patch("ofi_ml.continuous_learning.evaluate_bundle_on_dataset", side_effect=fake_eval):
            res = retrain_champion_if_improved(
                test_start_date="2024-10-01",
                version="cand-worse",
                promote=True,
                db_path=self.db_path,
                champion_pkl_path=self.champion_pkl,
                node_export_path=self.node_weights,
                candidates_dir=self.candidates_dir,
                min_samples=100,
            )

        self.assertFalse(res["promoted"])
        self.assertEqual(self.champion_pkl.read_bytes(), self.orig_pkl_bytes)
        self.assertEqual(self.node_weights.read_bytes(), self.orig_node_bytes)
        champs = _get_champion_row(self.db_path)
        self.assertEqual([c["version"] for c in champs], ["champ-v0"])

    def test_crashed_training_run_leaves_champion_unchanged(self) -> None:
        with mock.patch("ofi_ml.continuous_learning.run_training", side_effect=RuntimeError("Simulated training crash")):
            with self.assertRaises(RuntimeError):
                retrain_champion_if_improved(
                    test_start_date="2024-10-01",
                    version="cand-crash",
                    promote=True,
                    db_path=self.db_path,
                    champion_pkl_path=self.champion_pkl,
                    node_export_path=self.node_weights,
                    candidates_dir=self.candidates_dir,
                    min_samples=100,
                )

        self.assertEqual(self.champion_pkl.read_bytes(), self.orig_pkl_bytes)
        self.assertEqual(self.node_weights.read_bytes(), self.orig_node_bytes)
        champs = _get_champion_row(self.db_path)
        self.assertEqual([c["version"] for c in champs], ["champ-v0"])

    def test_champion_trained_on_test_set_is_detected_and_blocks_promotion(self) -> None:
        # Champion trained through 2024-09-30; test set starting 2024-09-01 overlaps!
        res = retrain_champion_if_improved(
            test_start_date="2024-09-01",
            version="cand-overlap",
            promote=True,
            db_path=self.db_path,
            champion_pkl_path=self.champion_pkl,
            node_export_path=self.node_weights,
            candidates_dir=self.candidates_dir,
            min_samples=100,
        )
        self.assertFalse(res["promoted"])
        self.assertTrue(res["champion_overlap"]["trained_on_test_set"])
        self.assertEqual(self.champion_pkl.read_bytes(), self.orig_pkl_bytes)

        # Also check legacy bundle without train_end_date
        legacy_overlap = check_champion_test_overlap(
            {"version": "ofi-v1.legacy", "trained_at": "2026-12-07T02:21:18Z"},
            "2025-02-01",
        )
        self.assertFalse(legacy_overlap["cutoff_recorded"])
        self.assertTrue(legacy_overlap["trained_on_test_set"])

    def test_strictly_better_candidate_promotes_cleanly(self) -> None:
        def fake_eval(bundle, X_test, labels_test):
            if bundle["version"] == "champ-v0":
                return {"logloss_1x2": 1.0200, "brier_1x2": 0.6100, "ece_1x2": 0.0350, "acc_1x2": 0.49, "holdout_samples": len(X_test)}
            return {"logloss_1x2": 0.9900, "brier_1x2": 0.5950, "ece_1x2": 0.0280, "acc_1x2": 0.52, "holdout_samples": len(X_test)}

        with mock.patch("ofi_ml.continuous_learning.evaluate_bundle_on_dataset", side_effect=fake_eval):
            res = retrain_champion_if_improved(
                test_start_date="2024-10-01",
                version="cand-better",
                promote=True,
                db_path=self.db_path,
                champion_pkl_path=self.champion_pkl,
                node_export_path=self.node_weights,
                candidates_dir=self.candidates_dir,
                min_samples=100,
            )

        self.assertTrue(res["promoted"])
        with open(self.champion_pkl, "rb") as f:
            promoted_bundle = pickle.load(f)
        self.assertEqual(promoted_bundle["version"], "cand-better")
        node_json = json.loads(self.node_weights.read_text(encoding="utf-8"))
        self.assertEqual(node_json["version"], "cand-better")
        champs = _get_champion_row(self.db_path)
        self.assertEqual([c["version"] for c in champs], ["cand-better"])

    def test_server_startup_with_no_champion_promotes_first_valid_model(self) -> None:
        from ofi_ml import server

        self.assertIs(server.retrain_champion_if_improved, retrain_champion_if_improved)

        fresh_root = self.root / "fresh_startup"
        fresh_root.mkdir(parents=True, exist_ok=True)
        fresh_db = fresh_root / "warehouse.db"
        fresh_candidates = fresh_root / "candidates"
        fresh_champ = fresh_root / "ofi_champion.pkl"
        fresh_node = fresh_root / "ofi_model_weights.json"
        _seed_synthetic_matches(fresh_db, n_matches=360)

        self.assertFalse(fresh_champ.exists())

        def _bootstrap_retrain(promote: bool = True):
            return retrain_champion_if_improved(
                test_start_date="2024-10-01",
                version="champ-bootstrap-v1",
                promote=promote,
                db_path=fresh_db,
                champion_pkl_path=fresh_champ,
                node_export_path=fresh_node,
                candidates_dir=fresh_candidates,
                min_samples=100,
            )

        with (
            mock.patch.object(server, "_BUNDLE", None),
            mock.patch.object(server, "CHAMPION_PKL", fresh_champ),
            mock.patch.object(server, "retrain_champion_if_improved", side_effect=_bootstrap_retrain),
        ):
            loaded = server._load_bundle()

        self.assertTrue(fresh_champ.exists())
        self.assertTrue(fresh_node.exists())
        self.assertEqual(loaded["version"], "champ-bootstrap-v1")
        champs = _get_champion_row(fresh_db)
        self.assertEqual([c["version"] for c in champs], ["champ-bootstrap-v1"])

    def test_legacy_champion_cutoff_2025_10_17_enforced_for_candidate_and_test(self) -> None:
        # Verify legacy champion cutoff lookup
        legacy_bundle = {"version": "ofi-v1.202612070221", "trained_at": "2026-12-07T02:21:18Z"}
        ov_before = check_champion_test_overlap(legacy_bundle, "2025-10-17")
        self.assertTrue(ov_before["cutoff_recorded"])
        self.assertEqual(ov_before["champion_train_end_date"], "2025-10-17")
        self.assertTrue(ov_before["trained_on_test_set"])

        ov_after = check_champion_test_overlap(legacy_bundle, "2025-10-18")
        self.assertTrue(ov_after["cutoff_recorded"])
        self.assertFalse(ov_after["trained_on_test_set"])

        # Seed matches spanning 2025-01-01 through 2026-03-01 and create a legacy-versioned champion
        leg_root = self.root / "legacy_gate"
        leg_root.mkdir(parents=True, exist_ok=True)
        leg_db = leg_root / "warehouse.db"
        leg_cand = leg_root / "candidates"
        leg_champ = leg_root / "ofi_champion.pkl"
        leg_node = leg_root / "ofi_model_weights.json"

        conn = init_db(leg_db)
        teams = [f"Team_{i}" for i in range(12)]
        rng = np.random.default_rng(77)
        start = date(2025, 1, 1)
        rows = []
        for idx in range(420):
            m_date = (start + timedelta(days=idx)).isoformat()
            hi = idx % 12
            ai = (idx * 5 + 1) % 12
            if hi == ai:
                ai = (ai + 1) % 12
            rows.append((m_date, "Testland", "Test League", "TST", teams[hi], teams[ai], int(rng.poisson(1.4)), int(rng.poisson(1.1)), 0, 0, "test"))
        conn.executemany(
            "INSERT OR IGNORE INTO matches (match_date, country, league, division_code, home_team, away_team, fthg, ftag, hthg, htag, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
        conn.commit()
        conn.close()

        # Train a dummy champion and strip train_end_date to simulate legacy ofi-v1.202612070221
        base = run_training(
            sync_first=False,
            version="ofi-v1.202612070221",
            test_start_date="2025-10-18",
            db_path=leg_db,
            candidates_dir=leg_cand,
            min_samples=100,
        )
        with open(Path(base["candidate_dir"]) / "candidate.pkl", "rb") as f:
            b = pickle.load(f)
        b.pop("train_end_date", None)
        b["metrics"].pop("train_end_date", None)
        with open(leg_champ, "wb") as f:
            pickle.dump(b, f)

        # Compare candidate against legacy champion with test_start_date=2025-12-01 (strictly after 2025-10-17)
        # Candidate MUST still train ONLY up to 2025-10-17!
        res = retrain_champion_if_improved(
            test_start_date="2025-12-01",
            version="cand-vs-legacy",
            promote=False,
            db_path=leg_db,
            champion_pkl_path=leg_champ,
            node_export_path=leg_node,
            candidates_dir=leg_cand,
            min_samples=100,
        )
        self.assertFalse(res["champion_overlap"]["trained_on_test_set"])
        self.assertLessEqual(res["split"]["train_end_date"], "2025-10-17")
        self.assertGreaterEqual(res["split"]["test_start_date"], "2025-12-01")
        self.assertLessEqual(res["new_metrics"]["train_end_date"], "2025-10-17")


if __name__ == "__main__":
    unittest.main()
