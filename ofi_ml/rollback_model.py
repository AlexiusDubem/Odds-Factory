"""
Safe OFI Model Rollback Utility.

Replaces unsafe `git checkout HEAD~1` commands that break whenever non-ML commits
land after a model promotion.

How it works:
- Inspects git history specifically for commits that changed `api/_lib/ofi_model_weights.json`
  (deduplicated by weights content hash so non-ML commits are ignored).
- Validates the target weights JSON schema, dimensions, and numeric finiteness BEFORE
  touching any file on disk.
- Supports `--list`, `--dry-run` (default), `--previous`, and `--to-commit <sha>`.
- Restores `api/_lib/ofi_model_weights.json` (and `api/_lib/ofi_live_profiles.json` when
  present at the target commit) atomically, and updates `ofi_ml/live_model_state.json`.
- Never pushes to git automatically; prints the exact verification and commit commands.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
WEIGHTS_REL = "api/_lib/ofi_model_weights.json"
PROFILES_REL = "api/_lib/ofi_live_profiles.json"
STATE_REL = "ofi_ml/live_model_state.json"

SAFE_ROLLBACK_CMD = "python -m ofi_ml.rollback_model --previous --apply"


def _atomic_write_text(target: Path, text: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, target)


def _git(args: List[str], repo_root: Path = REPO_ROOT) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=False,
    )


def validate_weights_payload(raw_text: str) -> Dict[str, Any]:
    """Validate serialized OFI weights JSON schema, feature lengths, and finite numbers."""
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON in weights file: {exc}") from exc

    if not isinstance(data, dict):
        raise ValueError("Weights payload must be a JSON object.")

    scaler = data.get("scaler")
    models = data.get("models")
    if not isinstance(scaler, dict) or not isinstance(models, dict):
        raise ValueError("Weights payload missing 'scaler' or 'models' section.")

    mean = scaler.get("mean")
    scale = scaler.get("scale")
    if not isinstance(mean, list) or not isinstance(scale, list) or len(mean) == 0 or len(mean) != len(scale):
        raise ValueError("Scaler mean/scale must be non-empty lists of equal length.")

    n_feat = len(mean)
    for arr_name, arr in (("scaler.mean", mean), ("scaler.scale", scale)):
        for v in arr:
            if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
                raise ValueError(f"Non-finite value in {arr_name}.")

    m1x2 = models.get("res_1x2")
    if not isinstance(m1x2, dict):
        raise ValueError("Missing required 'res_1x2' head in models.")
    w_1x2 = m1x2.get("weights")
    b_1x2 = m1x2.get("bias")
    if not isinstance(w_1x2, list) or len(w_1x2) != 3 or not isinstance(b_1x2, list) or len(b_1x2) != 3:
        raise ValueError("'res_1x2' must have 3 class weight vectors and 3 biases.")
    for row in w_1x2:
        if not isinstance(row, list) or len(row) != n_feat:
            raise ValueError(f"'res_1x2' weight row length mismatch (expected {n_feat}).")
        for v in row:
            if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
                raise ValueError("Non-finite weight in 'res_1x2'.")
    for v in b_1x2:
        if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
            raise ValueError("Non-finite bias in 'res_1x2'.")

    for head_name, head in models.items():
        if head_name == "res_1x2":
            continue
        if not isinstance(head, dict):
            raise ValueError(f"Head '{head_name}' must be a JSON object.")
        hw = head.get("weights")
        hb = head.get("bias")
        if isinstance(hw, list) and hw and isinstance(hw[0], list):
            # Multi-class head (e.g. ht_1x2)
            if not isinstance(hb, list) or len(hb) != len(hw):
                raise ValueError(f"Multi-class head '{head_name}' bias length mismatch.")
            for row in hw:
                if len(row) != n_feat:
                    raise ValueError(f"Head '{head_name}' weight row length mismatch (expected {n_feat}).")
                for v in row:
                    if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
                        raise ValueError(f"Non-finite weight in '{head_name}'.")
        else:
            if not isinstance(hw, list) or len(hw) != n_feat:
                raise ValueError(f"Binary head '{head_name}' weight length mismatch (expected {n_feat}).")
            if not isinstance(hb, (int, float)) or not math.isfinite(float(hb)):
                raise ValueError(f"Binary head '{head_name}' bias must be finite scalar.")
            for v in hw:
                if not isinstance(v, (int, float)) or not math.isfinite(float(v)):
                    raise ValueError(f"Non-finite weight in '{head_name}'.")

    return data


def list_model_revisions(repo_root: Path = REPO_ROOT, limit: int = 20) -> List[Dict[str, Any]]:
    """Return distinct git commits where `api/_lib/ofi_model_weights.json` changed."""
    res = _git(
        ["log", f"-n{limit}", "--format=%H|%cI|%s", "--", WEIGHTS_REL],
        repo_root=repo_root,
    )
    if res.returncode != 0:
        raise RuntimeError(f"git log failed: {res.stderr.strip()}")

    revisions: List[Dict[str, Any]] = []
    seen_hashes = set()
    for line in res.stdout.splitlines():
        parts = line.split("|", 2)
        if len(parts) != 3:
            continue
        sha, committed_at, subject = parts
        show = _git(["show", f"{sha}:{WEIGHTS_REL}"], repo_root=repo_root)
        if show.returncode != 0 or not show.stdout.strip():
            continue
        digest = hashlib.sha256(show.stdout.encode("utf-8")).hexdigest()[:12]
        if digest in seen_hashes:
            continue
        seen_hashes.add(digest)
        try:
            parsed = json.loads(show.stdout)
            version = str(parsed.get("version") or "unknown")
            model_type = str(parsed.get("model_type") or "unknown")
            feat_len = len((parsed.get("scaler") or {}).get("mean") or [])
            heads = list((parsed.get("models") or {}).keys())
        except Exception:
            version = "corrupt"
            model_type = "corrupt"
            feat_len = 0
            heads = []
        revisions.append(
            {
                "commit": sha,
                "short_commit": sha[:7],
                "committed_at": committed_at,
                "subject": subject,
                "version": version,
                "model_type": model_type,
                "feature_count": feat_len,
                "heads": heads,
                "sha256_prefix": digest,
            }
        )
    return revisions


def rollback_model(
    target_commit: Optional[str] = None,
    previous: bool = False,
    apply: bool = False,
    repo_root: Path = REPO_ROOT,
) -> Dict[str, Any]:
    """
    Safely preview or apply a rollback of OFI model weights & profiles to a validated
    historical model commit (never blindly using HEAD~1).
    """
    if not target_commit and not previous:
        raise ValueError("Specify either --previous or --to-commit <sha>.")

    weights_path = repo_root / WEIGHTS_REL
    profiles_path = repo_root / PROFILES_REL
    state_path = repo_root / STATE_REL

    current_digest = (
        hashlib.sha256(weights_path.read_text(encoding="utf-8").encode("utf-8")).hexdigest()[:12]
        if weights_path.exists()
        else None
    )
    current_version = "unknown"
    if weights_path.exists():
        try:
            current_version = str(json.loads(weights_path.read_text(encoding="utf-8")).get("version") or "unknown")
        except Exception:
            pass

    if previous:
        revs = list_model_revisions(repo_root=repo_root, limit=25)
        candidate = next((r for r in revs if r["sha256_prefix"] != current_digest), None)
        if not candidate:
            raise RuntimeError("No earlier distinct model weights revision found in git history.")
        target_sha = candidate["commit"]
    else:
        rev_parse = _git(["rev-parse", "--verify", f"{target_commit}^{{commit}}"], repo_root=repo_root)
        if rev_parse.returncode != 0:
            raise RuntimeError(f"Unknown commit '{target_commit}': {rev_parse.stderr.strip()}")
        target_sha = rev_parse.stdout.strip()

    show_weights = _git(["show", f"{target_sha}:{WEIGHTS_REL}"], repo_root=repo_root)
    if show_weights.returncode != 0:
        raise RuntimeError(f"Commit {target_sha[:7]} does not contain {WEIGHTS_REL}.")

    # Validate target weights BEFORE touching any file
    validated = validate_weights_payload(show_weights.stdout)
    target_version = str(validated.get("version") or "unknown")
    target_model_type = str(validated.get("model_type") or "logistic_only")
    target_feat_count = len(validated["scaler"]["mean"])
    target_heads = list(validated["models"].keys())

    # Check optional profiles and state at target commit
    show_profiles = _git(["show", f"{target_sha}:{PROFILES_REL}"], repo_root=repo_root)
    has_profiles = show_profiles.returncode == 0 and bool(show_profiles.stdout.strip())
    if has_profiles:
        json.loads(show_profiles.stdout)  # verify valid JSON

    show_state = _git(["show", f"{target_sha}:{STATE_REL}"], repo_root=repo_root)
    target_state_base: Dict[str, Any] = {}
    if show_state.returncode == 0 and show_state.stdout.strip():
        try:
            target_state_base = json.loads(show_state.stdout)
        except Exception:
            target_state_base = {}

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    next_state = {
        **target_state_base,
        "version": target_version,
        "model_type": target_model_type,
        "train_end_date": target_state_base.get("train_end_date") or validated.get("train_end_date") or "",
        "feature_count": target_feat_count,
        "rolled_back_at": now_iso,
        "rolled_back_from_version": current_version,
        "rolled_back_to_commit": target_sha[:7],
        "weights_path": WEIGHTS_REL,
        "profiles_path": PROFILES_REL,
        "rollback_command": SAFE_ROLLBACK_CMD,
    }

    if apply:
        _atomic_write_text(weights_path, show_weights.stdout)
        if has_profiles:
            _atomic_write_text(profiles_path, show_profiles.stdout)
        _atomic_write_text(state_path, json.dumps(next_state, indent=2) + "\n")

    return {
        "applied": bool(apply),
        "dry_run": not bool(apply),
        "from_version": current_version,
        "to_version": target_version,
        "to_commit": target_sha,
        "short_commit": target_sha[:7],
        "model_type": target_model_type,
        "feature_count": target_feat_count,
        "heads": target_heads,
        "restored_profiles": has_profiles,
        "state": next_state,
        "next_steps": [
            "Run parity & unit tests: PYTHONPATH=. pytest ofi_ml/tests && node --test api/_lib/__tests__/*.test.mjs",
            f"Commit rollback: git add {WEIGHTS_REL} {PROFILES_REL} {STATE_REL} && git commit -m \"revert(ml): rollback OFI model to {target_version} ({target_sha[:7]})\"",
        ],
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Safely inspect or roll back OFI model weights without HEAD~1.")
    parser.add_argument("--list", action="store_true", help="List distinct historical OFI model revisions.")
    parser.add_argument("--previous", action="store_true", help="Target the previous distinct model weights revision.")
    parser.add_argument("--to-commit", type=str, default=None, help="Target a specific git commit SHA.")
    parser.add_argument("--dry-run", action="store_true", help="Preview rollback without modifying files (default).")
    parser.add_argument("--apply", action="store_true", help="Write validated rollback files atomically.")
    args = parser.parse_args(argv)

    try:
        if args.list:
            revs = list_model_revisions()
            print(json.dumps(revs, indent=2))
            return 0

        if not args.previous and not args.to_commit:
            parser.print_help()
            return 2

        result = rollback_model(
            target_commit=args.to_commit,
            previous=args.previous,
            apply=bool(args.apply and not args.dry_run),
        )
        print(json.dumps(result, indent=2))
        return 0
    except Exception as exc:
        print(f"Rollback error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
