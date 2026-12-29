"""Parity tests verifying Python (train/server) and Node (ofi-runtime.js) produce identical features & probabilities."""

from __future__ import annotations

import json
import pickle
import subprocess
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

import numpy as np

from ofi_ml.data_loader import init_db
from ofi_ml.sync_weekly_data import export_live_profiles
from ofi_ml.train import predict_from_bundle, run_training

REPO_ROOT = Path(__file__).resolve().parents[2]


def _seed_matches(db_path: Path, n_matches: int = 360) -> None:
    conn = init_db(db_path)
    teams = [f"Club_{i}" for i in range(12)]
    strength = {f"Club_{i}": (i - 5.5) * 0.25 for i in range(12)}
    rng = np.random.default_rng(2026)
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
        rows.append((m_date, "Testland", "Test League", "E0", h_team, a_team, hg, ag, hthg, htag, "test"))
    conn.executemany(
        "INSERT OR IGNORE INTO matches (match_date, country, league, division_code, home_team, away_team, fthg, ftag, hthg, htag, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    conn.commit()
    conn.close()


class TestPythonNodeParity(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db_path = self.root / "warehouse.db"
        self.candidates_dir = self.root / "candidates"
        _seed_matches(self.db_path, n_matches=360)

        self.cand = run_training(
            sync_first=False,
            version="parity-v1",
            test_start_date="2024-10-01",
            db_path=self.db_path,
            candidates_dir=self.candidates_dir,
            min_samples=100,
        )
        with open(Path(self.cand["candidate_pkl"]), "rb") as f:
            self.bundle = pickle.load(f)
        self.weights_path = Path(self.cand["candidate_node_weights"])

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _run_node_predictions(self, fixtures: list) -> list:
        script = r"""
import fs from 'fs';
import { pathToFileURL } from 'url';
const [runtimePath, weightsPath, fixturesJson] = process.argv.slice(1);
const { predictFixtureWithOFI } = await import(pathToFileURL(runtimePath).href);
const weights = JSON.parse(fs.readFileSync(weightsPath, 'utf8'));
const fixtures = JSON.parse(fixturesJson);
const out = fixtures.map((f) => predictFixtureWithOFI(f.home, f.away, f.league, { matchDate: f.match_date, weights, liveProfiles: null, ...(f.extra || {}) }));
process.stdout.write(JSON.stringify(out));
"""
        runtime_path = str(REPO_ROOT / "api" / "_lib" / "ofi-runtime.js")
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script, runtime_path, str(self.weights_path), json.dumps(fixtures)],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        return json.loads(proc.stdout)

    def test_python_and_node_probabilities_and_features_match_exactly(self) -> None:
        fixtures = [
            {"home": "Club_0", "away": "Club_11", "league": "E0", "match_date": "2025-01-02"},
            {"home": "Club_11", "away": "Club_3", "league": "E0", "match_date": "2025-01-05"},
            {"home": "Club_5", "away": "UnknownFC", "league": "E0", "match_date": "2025-01-03"},
            {"home": "UnknownHome", "away": "UnknownAway", "league": "GLOBAL", "match_date": "2025-01-03"},
        ]

        node_preds = self._run_node_predictions(fixtures)
        self.assertEqual(len(node_preds), len(fixtures))

        key_map = [
            ("home_win", "homeWin"),
            ("draw", "draw"),
            ("away_win", "awayWin"),
            ("dc_1x", "dc1X"),
            ("dc_x2", "dcX2"),
            ("dc_12", "dc12"),
            ("o05", "over05"),
            ("o15", "over15"),
            ("o25", "over25"),
            ("o35", "over35"),
            ("btts", "bttsYes"),
            ("ht_o05", "htOver05"),
        ]

        for f, n_pred in zip(fixtures, node_preds):
            py_pred = predict_from_bundle(
                self.bundle,
                f["home"],
                f["away"],
                league_key=f["league"],
                match_date=f["match_date"],
            )
            self.assertEqual(py_pred["model_type"], "logistic_only")
            self.assertEqual(n_pred["modelType"], "logistic_only")

            # Every single one of the 18 features must match
            for i, (pf, nf) in enumerate(zip(py_pred["features"], n_pred["features"])):
                self.assertAlmostEqual(pf, nf, places=4, msg=f"Feature {i} mismatch for {f}")

            # Every probability must match within 1e-4
            for py_k, js_k in key_map:
                if py_k in py_pred["probabilities"] and py_pred["probabilities"][py_k] is not None:
                    self.assertAlmostEqual(
                        py_pred["probabilities"][py_k],
                        n_pred["probs"][js_k],
                        places=4,
                        msg=f"Prob {py_k}/{js_k} mismatch for {f}",
                    )

    def test_node_ignores_live_xg_and_odds_xg_injections(self) -> None:
        base_fx = {"home": "Club_0", "away": "Club_11", "league": "E0", "match_date": "2025-01-02"}
        injected_fx = {
            **base_fx,
            "extra": {"homeXgPerGame": 3.5, "awayXgPerGame": 0.2, "homeXgaPerGame": 0.1, "awayXgaPerGame": 3.9},
        }
        p_base, p_inj = self._run_node_predictions([base_fx, injected_fx])
        self.assertEqual(p_base["features"], p_inj["features"])
        self.assertEqual(p_base["probs"], p_inj["probs"])

    def test_export_live_profiles_refreshes_clubs_and_last_dates(self) -> None:
        out_path = self.root / "ofi_live_profiles.json"
        info = export_live_profiles(db_path=self.db_path, output_path=out_path, min_matches=4)
        self.assertEqual(info["clubs_count"], 12)
        payload = json.loads(out_path.read_text(encoding="utf-8"))
        sample_club = next(iter(payload["clubs"].values()))
        self.assertIn("n_roll", sample_club)
        self.assertIn("last_date", sample_club)
        self.assertTrue(len(sample_club["last_date"]) == 10)


if __name__ == "__main__":
    unittest.main()
