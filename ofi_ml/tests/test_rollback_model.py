"""Tests for safe OFI model rollback script (`ofi_ml/rollback_model.py`)."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from ofi_ml.rollback_model import (
    PROFILES_REL,
    SAFE_ROLLBACK_CMD,
    STATE_REL,
    WEIGHTS_REL,
    list_model_revisions,
    rollback_model,
    validate_weights_payload,
)


def _sample_weights(version: str, n_feat: int = 4) -> dict:
    return {
        "version": version,
        "model_type": "logistic_only",
        "train_end_date": "2025-10-01",
        "scaler": {"mean": [0.0] * n_feat, "scale": [1.0] * n_feat},
        "models": {
            "res_1x2": {
                "weights": [[0.1] * n_feat, [0.0] * n_feat, [-0.1] * n_feat],
                "bias": [0.2, 0.0, -0.2],
            },
            "o15": {"weights": [0.05] * n_feat, "bias": 0.7},
        },
    }


def _git(repo: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=str(repo), capture_output=True, text=True, check=True)
    return res.stdout.strip()


class TestSafeRollbackModel(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        _git(self.repo, "init")
        _git(self.repo, "config", "user.name", "Test User")
        _git(self.repo, "config", "user.email", "test@example.com")

        (self.repo / "api" / "_lib").mkdir(parents=True, exist_ok=True)
        (self.repo / "ofi_ml").mkdir(parents=True, exist_ok=True)

        # Commit 1: Model v1
        (self.repo / WEIGHTS_REL).write_text(json.dumps(_sample_weights("ofi-v1.0")), encoding="utf-8")
        (self.repo / PROFILES_REL).write_text(json.dumps({"clubs": {"arsenal": {"elo": 1800}}}), encoding="utf-8")
        (self.repo / STATE_REL).write_text(json.dumps({"version": "ofi-v1.0", "train_end_date": "2025-09-01"}), encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "chore(ml): promote v1")
        self.sha_v1 = _git(self.repo, "rev-parse", "HEAD")

        # Commit 2: Model v2
        (self.repo / WEIGHTS_REL).write_text(json.dumps(_sample_weights("ofi-v2.0")), encoding="utf-8")
        (self.repo / PROFILES_REL).write_text(json.dumps({"clubs": {"arsenal": {"elo": 1850}}}), encoding="utf-8")
        (self.repo / STATE_REL).write_text(json.dumps({"version": "ofi-v2.0", "train_end_date": "2025-10-17"}), encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "chore(ml): promote v2")
        self.sha_v2 = _git(self.repo, "rev-parse", "HEAD")

        # Commit 3 & 4: Unrelated UI/API commits (HEAD~1 is NOT the previous model!)
        (self.repo / "README.md").write_text("ui update 1\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "feat(ui): tweak button")
        (self.repo / "README.md").write_text("ui update 2\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "fix(api): fix header")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_previous_rollback_ignores_non_ml_commits_and_supports_dry_run(self) -> None:
        revs = list_model_revisions(repo_root=self.repo)
        self.assertEqual([r["version"] for r in revs], ["ofi-v2.0", "ofi-v1.0"])

        # Dry run must NOT modify files
        preview = rollback_model(previous=True, apply=False, repo_root=self.repo)
        self.assertTrue(preview["dry_run"])
        self.assertEqual(preview["from_version"], "ofi-v2.0")
        self.assertEqual(preview["to_version"], "ofi-v1.0")
        self.assertEqual(preview["to_commit"], self.sha_v1)
        still_live = json.loads((self.repo / WEIGHTS_REL).read_text(encoding="utf-8"))
        self.assertEqual(still_live["version"], "ofi-v2.0")

        # Apply restores v1 weights & profiles while leaving unrelated commits intact
        applied = rollback_model(previous=True, apply=True, repo_root=self.repo)
        self.assertTrue(applied["applied"])
        restored = json.loads((self.repo / WEIGHTS_REL).read_text(encoding="utf-8"))
        self.assertEqual(restored["version"], "ofi-v1.0")
        restored_profiles = json.loads((self.repo / PROFILES_REL).read_text(encoding="utf-8"))
        self.assertEqual(restored_profiles["clubs"]["arsenal"]["elo"], 1800)
        restored_state = json.loads((self.repo / STATE_REL).read_text(encoding="utf-8"))
        self.assertEqual(restored_state["version"], "ofi-v1.0")
        self.assertEqual(restored_state["rollback_command"], SAFE_ROLLBACK_CMD)
        self.assertEqual((self.repo / "README.md").read_text(encoding="utf-8"), "ui update 2\n")

    def test_rejects_corrupt_or_mismatched_weights(self) -> None:
        with self.assertRaises(ValueError):
            validate_weights_payload("{not json")
        bad = _sample_weights("bad", n_feat=4)
        bad["models"]["o15"]["weights"] = [0.1, 0.2]  # mismatched length
        with self.assertRaises(ValueError):
            validate_weights_payload(json.dumps(bad))
        bad_nan = _sample_weights("bad_nan", n_feat=2)
        bad_nan["scaler"]["mean"] = [0.0, float("nan")]
        with self.assertRaises(ValueError):
            validate_weights_payload(json.dumps(bad_nan, allow_nan=True))


if __name__ == "__main__":
    unittest.main()
