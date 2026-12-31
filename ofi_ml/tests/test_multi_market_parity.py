"""Python/Node parity & validation integrity tests for all 21 OFI model heads."""

from __future__ import annotations

import json
import math
import subprocess
import unittest
from pathlib import Path

import numpy as np

from ofi_ml.features import build_feature_vector_from_profiles
from ofi_ml.rollback_model import validate_weights_payload

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
WEIGHTS_PATH = REPO_ROOT / "api" / "_lib" / "ofi_model_weights.json"
PROFILES_PATH = REPO_ROOT / "api" / "_lib" / "ofi_live_profiles.json"
REPORT_PATH = REPO_ROOT / "ofi_ml" / "reports" / "multi_market_validation.json"

ADOPTED_HEADS = [
    "home_o05",
    "home_o15",
    "away_o05",
    "away_o15",
    "ah_home_m15",
    "ah_away_m15",
    "home_wtn",
    "away_wtn",
    "home_and_o15",
    "away_and_o15",
    "dc_1x_and_o15",
    "dc_x2_and_o15",
    "ht_1x2",
    "ht_o15",
]


def _sigmoid(z: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-35.0, min(35.0, z))))


def _softmax(logits):
    m = max(logits)
    exps = [math.exp(v - m) for v in logits]
    s = sum(exps) or 1.0
    return [e / s for e in exps]


class TestMultiMarketParity(unittest.TestCase):
    def test_weights_schema_valid_and_all_adopted_heads_present(self) -> None:
        raw = WEIGHTS_PATH.read_text(encoding="utf-8")
        data = validate_weights_payload(raw)
        for head in ADOPTED_HEADS:
            self.assertIn(head, data["models"], f"Missing validated head {head}")

        report = json.loads(REPORT_PATH.read_text(encoding="utf-8"))
        self.assertEqual(sorted(report["adopted_heads"]), sorted(ADOPTED_HEADS))
        # Ensure corners, cards, shots were honestly rejected
        for rejected in ("crn_o85", "crn_o95", "crd_o35", "crd_o45", "sot_o75"):
            self.assertIn(rejected, report["rejected_heads"])

    def test_python_node_parity_across_all_21_heads(self) -> None:
        weights = json.loads(WEIGHTS_PATH.read_text(encoding="utf-8"))
        profiles = json.loads(PROFILES_PATH.read_text(encoding="utf-8"))
        clubs = profiles["clubs"]
        leagues = profiles["leagues"]

        mean = np.asarray(weights["scaler"]["mean"], dtype=np.float64)
        scale = np.asarray(weights["scaler"]["scale"], dtype=np.float64)
        n_feat = len(mean)

        fixtures = [
            ("Arsenal", "Chelsea", "E0", "2026-12-31"),
            ("Barcelona", "Real Madrid", "SP1", "2026-12-31"),
            ("Inter", "Milan", "I1", "2026-12-31"),
        ]

        node_script = """
import { predictFixtureWithOFI } from './api/_lib/ofi-runtime.js';
const fixtures = JSON.parse(process.argv[1]);
const out = fixtures.map(([h, a, lg, dt]) => predictFixtureWithOFI(h, a, lg, { matchDate: dt }));
console.log(JSON.stringify(out));
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, json.dumps(fixtures)],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        node_preds = json.loads(proc.stdout)

        head_to_node_key = {
            "home_o05": "homeOver05",
            "home_o15": "homeOver15",
            "away_o05": "awayOver05",
            "away_o15": "awayOver15",
            "ah_home_m15": "ahHomeMinus15",
            "ah_away_m15": "ahAwayMinus15",
            "home_wtn": "homeWinToNil",
            "away_wtn": "awayWinToNil",
            "home_and_o15": "homeAndOver15",
            "away_and_o15": "awayAndOver15",
            "dc_1x_and_o15": "dc1XAndOver15",
            "dc_x2_and_o15": "dcX2AndOver15",
            "ht_o15": "htOver15",
        }

        for idx, (h, a, lg, dt) in enumerate(fixtures):
            hc = clubs.get(h.lower())
            ac = clubs.get(a.lower())
            lg_goals = leagues.get(lg, {}).get("avg_goals", 2.62)
            vec, _ = build_feature_vector_from_profiles(hc, ac, lg_goals, dt)
            x_s = (np.asarray(vec[:n_feat], dtype=np.float64) - mean) / np.where(scale == 0, 1.0, scale)
            n_probs = node_preds[idx]["probs"]

            for head_name, node_key in head_to_node_key.items():
                head = weights["models"][head_name]
                py_p = _sigmoid(float(np.dot(head["weights"], x_s) + head["bias"]))
                self.assertIsNotNone(n_probs[node_key])
                self.assertLess(abs(py_p - n_probs[node_key]), 1e-5, f"Parity mismatch on {head_name} for {h} vs {a}")

            # 3-class ht_1x2 parity
            ht_head = weights["models"]["ht_1x2"]
            logits = [float(np.dot(row, x_s) + ht_head["bias"][c]) for c, row in enumerate(ht_head["weights"])]
            py_ht = _softmax(logits)
            self.assertLess(abs(py_ht[0] - n_probs["htHomeWin"]), 1e-5)
            self.assertLess(abs(py_ht[1] - n_probs["htDraw"]), 1e-5)
            self.assertLess(abs(py_ht[2] - n_probs["htAwayWin"]), 1e-5)


if __name__ == "__main__":
    unittest.main()
