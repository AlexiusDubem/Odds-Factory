"""
OFI Model Training & Chronological Evaluation Pipeline.

Trains specialist calibrated football models strictly on chronological pre-match
features (zero future leakage), evaluates out-of-sample Log Loss, Brier Score,
and Calibration Error (ECE), and writes outputs ONLY to a candidate directory.

Training NEVER overwrites `ofi_champion.pkl`, `api/_lib/ofi_model_weights.json`,
or `is_champion` in SQLite. Promotion happens exclusively through
`promote_candidate()` after the retrain gate verifies improvement on unseen
later matches.
"""

from __future__ import annotations

import argparse
import json
import os
import pickle
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss
from sklearn.preprocessing import StandardScaler

from .data_loader import DB_PATH, init_db, load_matches_chronological, sync_historical_warehouse
from .features import (
    FEATURE_NAMES,
    HOME_ELO_ADV,
    ChronologicalStateTracker,
    build_feature_vector_from_profiles,
    normalize_team,
)

BASE_DIR = Path(__file__).resolve().parent
ARTIFACTS_DIR = BASE_DIR / "artifacts"
CANDIDATES_DIR = ARTIFACTS_DIR / "candidates"
CHAMPION_PKL = ARTIFACTS_DIR / "ofi_champion.pkl"
NODE_EXPORT_PATH = BASE_DIR.parent / "api" / "_lib" / "ofi_model_weights.json"
LIVE_PROFILES_PATH = BASE_DIR.parent / "api" / "_lib" / "ofi_live_profiles.json"
MODEL_TYPE = "logistic_only"


def compute_binary_ece(y_true: np.ndarray, y_prob: np.ndarray, n_bins: int = 10) -> float:
    """Expected Calibration Error (ECE) for binary probabilities."""
    y_t = np.asarray(y_true, dtype=np.float64)
    y_p = np.clip(np.asarray(y_prob, dtype=np.float64), 0.0, 1.0)
    n = len(y_t)
    if n == 0:
        return 0.0
    bins = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    for i in range(n_bins):
        lo, hi = bins[i], bins[i + 1]
        if i == n_bins - 1:
            mask = (y_p >= lo) & (y_p <= hi)
        else:
            mask = (y_p >= lo) & (y_p < hi)
        cnt = int(np.sum(mask))
        if cnt > 0:
            ece += (cnt / n) * abs(float(np.mean(y_t[mask])) - float(np.mean(y_p[mask])))
    return float(ece)


def compute_multiclass_ece(y_true: np.ndarray, y_prob: np.ndarray, n_bins: int = 10) -> float:
    """Class-wise mean Expected Calibration Error (ECE) for multi-class probabilities."""
    y_t = np.asarray(y_true, dtype=np.int64)
    probs = np.asarray(y_prob, dtype=np.float64)
    if len(y_t) == 0:
        return 0.0
    n_classes = probs.shape[1]
    class_eces = [
        compute_binary_ece((y_t == c).astype(np.float64), probs[:, c], n_bins=n_bins)
        for c in range(n_classes)
    ]
    return float(np.mean(class_eces))


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, target)


def _atomic_write_text(target: Path, text: str) -> None:
    _atomic_write_bytes(target, text.encode("utf-8"))


def _atomic_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(dst.suffix + ".tmp")
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def build_chronological_dataset(
    matches: List[Dict[str, Any]],
    stop_tracker_before_date: Optional[str] = None,
) -> Tuple[np.ndarray, Dict[str, np.ndarray], List[str], ChronologicalStateTracker]:
    """
    Build strictly pre-match feature matrix, labels, and match dates.

    If `stop_tracker_before_date` is provided, returns a snapshot of the tracker
    state as of right before that date as well as continuing feature extraction
    chronologically.
    """
    tracker = ChronologicalStateTracker()
    X_rows: List[List[float]] = []
    match_dates: List[str] = []
    y_1x2: List[int] = []   # 0=Home, 1=Draw, 2=Away
    y_o05: List[int] = []
    y_o15: List[int] = []
    y_o25: List[int] = []
    y_o35: List[int] = []
    y_btts: List[int] = []
    y_ht05: List[int] = []
    valid_ht_mask: List[bool] = []

    for m in matches:
        m_date = str(m.get("match_date") or "")[:10]
        vec, meta = tracker.extract_pre_match_features(
            m["home_team"],
            m["away_team"],
            str(m.get("division_code") or m.get("league") or "GLOBAL"),
            m_date,
        )

        # Warm-up burn-in: only evaluate once both teams have >=3 historical appearances
        if meta["home_samples"] >= 3 and meta["away_samples"] >= 3:
            hg = int(m["fthg"])
            ag = int(m["ftag"])
            tot = hg + ag
            X_rows.append(vec)
            match_dates.append(m_date)
            y_1x2.append(0 if hg > ag else (1 if hg == ag else 2))
            y_o05.append(1 if tot >= 1 else 0)
            y_o15.append(1 if tot >= 2 else 0)
            y_o25.append(1 if tot >= 3 else 0)
            y_o35.append(1 if tot >= 4 else 0)
            y_btts.append(1 if (hg > 0 and ag > 0) else 0)
            if m.get("hthg") is not None and m.get("htag") is not None:
                y_ht05.append(1 if (int(m["hthg"]) + int(m["htag"])) >= 1 else 0)
                valid_ht_mask.append(True)
            else:
                y_ht05.append(0)
                valid_ht_mask.append(False)

        tracker.update_post_match(m)

    X = np.asarray(X_rows, dtype=np.float64)
    labels = {
        "res_1x2": np.asarray(y_1x2, dtype=np.int64),
        "o05": np.asarray(y_o05, dtype=np.int64),
        "o15": np.asarray(y_o15, dtype=np.int64),
        "o25": np.asarray(y_o25, dtype=np.int64),
        "o35": np.asarray(y_o35, dtype=np.int64),
        "btts": np.asarray(y_btts, dtype=np.int64),
        "ht_o05": np.asarray(y_ht05, dtype=np.int64),
        "valid_ht": np.asarray(valid_ht_mask, dtype=bool),
    }
    return X, labels, match_dates, tracker


def _build_dataset(matches: List[Dict[str, Any]]) -> Tuple[np.ndarray, Dict[str, np.ndarray], ChronologicalStateTracker]:
    X, labels, _, tracker = build_chronological_dataset(matches)
    return X, labels, tracker


def resolve_chronological_split(
    match_dates: List[str],
    test_start_date: Optional[str] = None,
    train_ratio: float = 0.8,
    max_train_date: Optional[str] = None,
) -> Tuple[np.ndarray, np.ndarray, str, str, str, str]:
    """
    Compute strict non-overlapping chronological train/test boolean masks.

    Every train match has `match_date < resolved_test_start_date` (and
    `match_date <= max_train_date` when specified), and every test match has
    `match_date >= resolved_test_start_date`. No calendar day ever straddles
    train and test.
    """
    dates_arr = np.asarray(match_dates, dtype=object)
    n = len(dates_arr)
    if n < 2:
        raise RuntimeError(f"Insufficient dated samples for chronological split: {n}")

    if test_start_date:
        cutoff = str(test_start_date)[:10]
    else:
        split_idx = max(1, min(n - 1, int(n * train_ratio)))
        cutoff = str(dates_arr[split_idx])[:10]
        # If cutoff equals the very first date, advance to the next distinct date
        if cutoff <= str(dates_arr[0])[:10]:
            unique_dates = sorted(set(str(d)[:10] for d in dates_arr))
            if len(unique_dates) < 2:
                raise RuntimeError("All samples share a single date; cannot form a chronological holdout.")
            cutoff = unique_dates[max(1, int(len(unique_dates) * train_ratio))]

    train_cap = str(max_train_date)[:10] if max_train_date else None
    if train_cap is not None:
        train_mask = np.asarray([str(d)[:10] < cutoff and str(d)[:10] <= train_cap for d in dates_arr], dtype=bool)
    else:
        train_mask = np.asarray([str(d)[:10] < cutoff for d in dates_arr], dtype=bool)
    test_mask = np.asarray([str(d)[:10] >= cutoff for d in dates_arr], dtype=bool)

    if not np.any(train_mask) or not np.any(test_mask):
        raise RuntimeError(
            f"Chronological split at {cutoff} produced empty partition "
            f"(train={int(np.sum(train_mask))}, test={int(np.sum(test_mask))})."
        )

    train_dates = [str(d)[:10] for d, keep in zip(dates_arr, train_mask) if keep]
    test_dates = [str(d)[:10] for d, keep in zip(dates_arr, test_mask) if keep]
    return (
        train_mask,
        test_mask,
        train_dates[0],
        train_dates[-1],
        test_dates[0],
        test_dates[-1],
    )


def _predict_1x2_probs(bundle: Dict[str, Any], X: np.ndarray, X_scaled: np.ndarray) -> np.ndarray:
    """Predict 1X2 probabilities using the bundle's exact architecture (logistic_only or legacy ensemble)."""
    p_lr = bundle["lr_1x2"].predict_proba(X_scaled)
    if bundle.get("model_type") == "logistic_only" or bundle.get("gb_1x2") is None:
        probs = np.clip(p_lr, 1e-6, 1.0 - 1e-6)
    else:
        p_gb = bundle["gb_1x2"].predict_proba(X)
        probs = np.clip(0.45 * p_lr + 0.55 * p_gb, 0.01, 0.98)
    probs /= probs.sum(axis=1, keepdims=True)
    return probs


def _predict_binary_probs(head: Dict[str, Any], X: np.ndarray, X_scaled: np.ndarray, is_logistic_only: bool) -> np.ndarray:
    p_lr = head["lr"].predict_proba(X_scaled)[:, 1]
    if is_logistic_only or head.get("gb") is None:
        return np.clip(p_lr, 1e-6, 1.0 - 1e-6)
    p_gb = head["gb"].predict_proba(X)[:, 1]
    return np.clip(0.45 * p_lr + 0.55 * p_gb, 0.01, 0.99)


def evaluate_bundle_on_dataset(
    bundle: Dict[str, Any],
    X_test: np.ndarray,
    labels_test: Dict[str, np.ndarray],
) -> Dict[str, Any]:
    """Evaluate a champion or candidate bundle on a given holdout dataset."""
    if len(X_test) == 0:
        raise RuntimeError("Cannot evaluate model on an empty test set.")

    scaler = bundle["scaler"]
    X_te_s = scaler.transform(X_test)
    is_lr_only = bundle.get("model_type") == "logistic_only" or bundle.get("gb_1x2") is None

    p1x2 = _predict_1x2_probs(bundle, X_test, X_te_s)

    y1x2 = labels_test["res_1x2"]
    acc_1x2 = float(accuracy_score(y1x2, np.argmax(p1x2, axis=1)))
    ll_1x2 = float(log_loss(y1x2, p1x2, labels=[0, 1, 2]))
    y1x2_oh = np.eye(3)[y1x2]
    brier_1x2 = float(np.mean(np.sum((p1x2 - y1x2_oh) ** 2, axis=1)))
    ece_1x2 = compute_multiclass_ece(y1x2, p1x2)

    out: Dict[str, Any] = {
        "holdout_samples": int(len(X_test)),
        "acc_1x2": round(acc_1x2, 5),
        "logloss_1x2": round(ll_1x2, 5),
        "brier_1x2": round(brier_1x2, 5),
        "ece_1x2": round(ece_1x2, 5),
    }

    heads = bundle.get("heads", {})
    for name in ["o05", "o15", "o25", "o35", "btts"]:
        if name not in heads or name not in labels_test:
            continue
        head = heads[name]
        y_bin = labels_test[name]
        p_bin = _predict_binary_probs(head, X_test, X_te_s, is_lr_only)
        out[f"brier_{name}"] = round(float(brier_score_loss(y_bin, p_bin)), 5)
        out[f"logloss_{name}"] = round(float(log_loss(y_bin, p_bin, labels=[0, 1])), 5)
        out[f"ece_{name}"] = round(compute_binary_ece(y_bin, p_bin), 5)

    if "ht_o05" in heads and "valid_ht" in labels_test and "ht_o05" in labels_test:
        ht_mask = labels_test["valid_ht"]
        if np.any(ht_mask):
            head = heads["ht_o05"]
            y_ht = labels_test["ht_o05"][ht_mask]
            p_ht = _predict_binary_probs(head, X_test[ht_mask], X_te_s[ht_mask], is_lr_only)
            out["brier_ht_o05"] = round(float(brier_score_loss(y_ht, p_ht)), 5)
            out["logloss_ht_o05"] = round(float(log_loss(y_ht, p_ht, labels=[0, 1])), 5)
            out["ece_ht_o05"] = round(compute_binary_ece(y_ht, p_ht), 5)

    return out


def predict_from_bundle(
    bundle: Dict[str, Any],
    home_team: str,
    away_team: str,
    league_key: str = "GLOBAL",
    match_date: str = "",
    clubs_override: Optional[Dict[str, Any]] = None,
    leagues_override: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Single Python inference function mirroring `api/_lib/ofi-runtime.js` exactly.
    Uses `build_feature_vector_from_profiles` with identical rolling goals,
    shrinkage, and rest days.
    """
    clubs = clubs_override if clubs_override is not None else bundle.get("tracker_clubs", {})
    priors = leagues_override if leagues_override is not None else bundle.get("league_priors", {})

    hk = normalize_team(home_team)
    ak = normalize_team(away_team)
    hc = clubs.get(hk)
    ac = clubs.get(ak)
    lk = str(league_key or "GLOBAL").strip()
    lg_goals = float((priors.get(lk) or {}).get("avg_goals", 2.62))
    home_elo_adv = float(bundle.get("home_elo_adv", HOME_ELO_ADV))

    vec_list, meta = build_feature_vector_from_profiles(
        hc=hc,
        ac=ac,
        lg_goals=lg_goals,
        match_date=match_date,
        home_elo_adv=home_elo_adv,
    )
    n_expected = int(getattr(bundle["scaler"], "n_features_in_", len(vec_list)))
    vec_trimmed = vec_list[:n_expected]
    vec = np.asarray([vec_trimmed], dtype=np.float64)
    vec_s = bundle["scaler"].transform(vec)
    is_lr_only = bundle.get("model_type") == "logistic_only" or bundle.get("gb_1x2") is None

    p1x2 = _predict_1x2_probs(bundle, vec, vec_s)[0]
    p_h, p_d, p_a = float(p1x2[0]), float(p1x2[1]), float(p1x2[2])

    probs: Dict[str, Optional[float]] = {
        "home_win": round(p_h, 6),
        "draw": round(p_d, 6),
        "away_win": round(p_a, 6),
        "dc_1x": round(p_h + p_d, 6),
        "dc_x2": round(p_d + p_a, 6),
        "dc_12": round(p_h + p_a, 6),
    }

    for head_name, head in bundle.get("heads", {}).items():
        p_val = float(_predict_binary_probs(head, vec, vec_s, is_lr_only)[0])
        probs[head_name] = round(p_val, 6)

    return {
        "engine": "OFI",
        "model_type": bundle.get("model_type", "legacy_ensemble"),
        "version": bundle["version"],
        "home_team": home_team,
        "away_team": away_team,
        "league": league_key,
        "match_date": match_date,
        "home_elo": meta["home_elo"],
        "away_elo": meta["away_elo"],
        "expected_goals_home": round(meta["exp_home_goals"], 2),
        "expected_goals_away": round(meta["exp_away_goals"], 2),
        "expected_total_goals": round(meta["exp_home_goals"] + meta["exp_away_goals"], 2),
        "projected_corners": round(meta["home_corners"] + meta["away_corners"], 1),
        "projected_cards": round(meta["home_cards"] + meta["away_cards"], 1),
        "known_home": bool(hc),
        "known_away": bool(ac),
        "known_clubs_matched": bool(hc and ac),
        "features": vec_list,
        "probabilities": probs,
    }


def _train_binary_head(
    X_train: np.ndarray,
    y_train: np.ndarray,
    X_test: np.ndarray,
    y_test: np.ndarray,
    scaler: StandardScaler,
) -> Dict[str, Any]:
    X_tr_s = scaler.transform(X_train)
    X_te_s = scaler.transform(X_test)

    lr = LogisticRegression(C=0.45, max_iter=600)
    lr.fit(X_tr_s, y_train)

    p_lr = np.clip(lr.predict_proba(X_te_s)[:, 1], 1e-6, 1.0 - 1e-6)

    return {
        "lr": lr,
        "gb": None,
        "weights": [round(float(w), 6) for w in lr.coef_[0]],
        "bias": round(float(lr.intercept_[0]), 6),
        "brier": round(float(brier_score_loss(y_test, p_lr)), 5),
        "logloss": round(float(log_loss(y_test, p_lr, labels=[0, 1])), 5),
        "ece": round(compute_binary_ece(y_test, p_lr), 5),
    }


def run_training(
    sync_first: bool = False,
    version: Optional[str] = None,
    test_start_date: Optional[str] = None,
    max_train_date: Optional[str] = None,
    db_path: Path = DB_PATH,
    candidates_dir: Path = CANDIDATES_DIR,
    min_samples: int = 300,
) -> Dict[str, Any]:
    """
    Train a candidate model on matches strictly before the holdout split and save
    all artifacts ONLY inside `candidates_dir/<version>/`.

    Never touches `ofi_champion.pkl`, `api/_lib/ofi_model_weights.json`, or
    `model_registry.is_champion`.
    """
    if sync_first:
        sync_stats = sync_historical_warehouse()
        print(f"[OFI Warehouse Sync] {sync_stats}")

    matches = load_matches_chronological(db_path=db_path)
    if len(matches) < min_samples and db_path == DB_PATH:
        sync_stats = sync_historical_warehouse()
        print(f"[OFI Initial Warehouse Sync] {sync_stats}")
        matches = load_matches_chronological(db_path=db_path)

    X, labels, match_dates, tracker = build_chronological_dataset(matches)
    n_samples = len(X)
    if n_samples < min_samples:
        raise RuntimeError(f"Insufficient training samples after warm-up: {n_samples}")

    (
        train_mask,
        test_mask,
        train_start_date,
        train_end_date,
        resolved_test_start,
        test_end_date,
    ) = resolve_chronological_split(
        match_dates,
        test_start_date=test_start_date,
        max_train_date=max_train_date,
    )

    X_train, X_test = X[train_mask], X[test_mask]
    labels_test = {k: v[test_mask] for k, v in labels.items()}

    scaler = StandardScaler()
    scaler.fit(X_train)
    X_tr_s = scaler.transform(X_train)

    # 1) Multi-class 1X2 Outcome head (LogisticRegression — identical in Python & Node)
    y1x2_tr = labels["res_1x2"][train_mask]
    lr_1x2 = LogisticRegression(C=0.5, max_iter=700)
    lr_1x2.fit(X_tr_s, y1x2_tr)

    # 2) Binary Goal & BTTS specialist heads
    heads: Dict[str, Any] = {}
    for name in ["o05", "o15", "o25", "o35", "btts"]:
        y_tr = labels[name][train_mask]
        y_te = labels[name][test_mask]
        if len(np.unique(y_tr)) < 2:
            continue
        heads[name] = _train_binary_head(X_train, y_tr, X_test, y_te, scaler)

    # 3) First-Half Over 0.5 head (using matches with recorded HT scores, strictly same train/test split)
    ht_train_mask = train_mask & labels["valid_ht"]
    ht_test_mask = test_mask & labels["valid_ht"]
    if int(np.sum(ht_train_mask)) >= 50 and int(np.sum(ht_test_mask)) >= 10:
        y_ht_tr = labels["ht_o05"][ht_train_mask]
        if len(np.unique(y_ht_tr)) >= 2:
            heads["ht_o05"] = _train_binary_head(
                X[ht_train_mask],
                y_ht_tr,
                X[ht_test_mask],
                labels["ht_o05"][ht_test_mask],
                scaler,
            )

    trained_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    model_version = version or f"ofi-v1.{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"

    exported_clubs = tracker.export_club_profiles(min_matches=4)
    exported_leagues = tracker.export_league_priors()

    candidate_bundle: Dict[str, Any] = {
        "version": model_version,
        "model_type": MODEL_TYPE,
        "home_elo_adv": HOME_ELO_ADV,
        "trained_at": trained_at,
        "train_start_date": train_start_date,
        "train_end_date": train_end_date,
        "test_start_date": resolved_test_start,
        "test_end_date": test_end_date,
        "feature_names": FEATURE_NAMES,
        "scaler": scaler,
        "lr_1x2": lr_1x2,
        "gb_1x2": None,
        "heads": {k: {"lr": v["lr"], "gb": None} for k, v in heads.items()},
        "tracker_clubs": exported_clubs,
        "league_priors": exported_leagues,
    }

    eval_metrics = evaluate_bundle_on_dataset(candidate_bundle, X_test, labels_test)

    metrics = {
        "version": model_version,
        "trained_at": trained_at,
        "raw_matches": len(matches),
        "training_samples": int(len(X_train)),
        "total_samples": int(n_samples),
        "train_start_date": train_start_date,
        "train_end_date": train_end_date,
        "test_start_date": resolved_test_start,
        "test_end_date": test_end_date,
        **eval_metrics,
    }
    candidate_bundle["metrics"] = metrics

    # Save ONLY to candidate directory — never touch champion files!
    candidate_dir = Path(candidates_dir) / model_version
    candidate_dir.mkdir(parents=True, exist_ok=True)
    candidate_pkl_path = candidate_dir / "candidate.pkl"
    candidate_node_path = candidate_dir / "ofi_model_weights.json"
    candidate_metrics_path = candidate_dir / "metrics.json"

    _atomic_write_bytes(candidate_pkl_path, pickle.dumps(candidate_bundle))

    node_export = {
        "version": model_version,
        "model_type": MODEL_TYPE,
        "home_elo_adv": HOME_ELO_ADV,
        "trained_at": trained_at,
        "train_start_date": train_start_date,
        "train_end_date": train_end_date,
        "test_start_date": resolved_test_start,
        "test_end_date": test_end_date,
        "feature_names": FEATURE_NAMES,
        "metrics": metrics,
        "scaler": {
            "mean": [round(float(v), 6) for v in scaler.mean_],
            "scale": [round(float(v), 6) for v in scaler.scale_],
        },
        "models": {
            "res_1x2": {
                "weights": [[round(float(w), 6) for w in row] for row in lr_1x2.coef_],
                "bias": [round(float(b), 6) for b in lr_1x2.intercept_],
            },
            **{
                k: {"weights": v["weights"], "bias": v["bias"]}
                for k, v in heads.items()
            },
        },
        "leagues": exported_leagues,
        "clubs": exported_clubs,
    }
    _atomic_write_text(candidate_node_path, json.dumps(node_export, separators=(",", ":")))
    _atomic_write_text(candidate_metrics_path, json.dumps(metrics, indent=2))

    # Log candidate to SQLite model_registry with is_champion = 0 (never touch existing champion!)
    conn = init_db(db_path)
    conn.execute(
        """
        INSERT OR REPLACE INTO model_registry (
            version, trained_at, sample_count, brier_1x2, logloss_1x2,
            brier_o15, brier_o25, brier_btts, is_champion, metrics_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        """,
        (
            model_version,
            trained_at,
            int(len(X_train)),
            metrics["brier_1x2"],
            metrics["logloss_1x2"],
            metrics.get("brier_o15"),
            metrics.get("brier_o25"),
            metrics.get("brier_btts"),
            json.dumps(metrics),
        ),
    )
    conn.commit()
    conn.close()

    return {
        **metrics,
        "candidate_dir": str(candidate_dir),
        "candidate_pkl": str(candidate_pkl_path),
        "candidate_node_weights": str(candidate_node_path),
        "promoted": False,
    }


def promote_candidate(
    candidate_dir: Path,
    db_path: Path = DB_PATH,
    champion_pkl_path: Path = CHAMPION_PKL,
    node_export_path: Path = NODE_EXPORT_PATH,
    promotion_type: str = "gate",
    promotion_reason: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Atomically promote a validated candidate directory to champion.

    Copies `candidate.pkl` -> `champion_pkl_path` and `ofi_model_weights.json` ->
    `node_export_path`, then flips `is_champion = 1` in SQLite inside one
    transaction.
    """
    c_dir = Path(candidate_dir)
    c_pkl = c_dir / "candidate.pkl"
    c_node = c_dir / "ofi_model_weights.json"
    c_metrics_path = c_dir / "metrics.json"

    if not c_pkl.exists() or not c_node.exists() or not c_metrics_path.exists():
        raise FileNotFoundError(f"Incomplete candidate directory: {c_dir}")

    metrics = json.loads(c_metrics_path.read_text(encoding="utf-8"))
    version = str(metrics["version"])
    metrics["promotion_type"] = promotion_type
    metrics["promoted_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if promotion_reason:
        metrics["promotion_reason"] = promotion_reason

    _atomic_copy(c_pkl, Path(champion_pkl_path))
    _atomic_copy(c_node, Path(node_export_path))

    conn = init_db(db_path)
    try:
        conn.execute("UPDATE model_registry SET is_champion = 0")
        conn.execute(
            """
            INSERT OR REPLACE INTO model_registry (
                version, trained_at, sample_count, brier_1x2, logloss_1x2,
                brier_o15, brier_o25, brier_btts, is_champion, metrics_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (
                version,
                metrics.get("trained_at"),
                metrics.get("training_samples"),
                metrics.get("brier_1x2"),
                metrics.get("logloss_1x2"),
                metrics.get("brier_o15"),
                metrics.get("brier_o25"),
                metrics.get("brier_btts"),
                json.dumps(metrics),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    return {
        "promoted": True,
        "version": version,
        "promotion_type": promotion_type,
        "promotion_reason": promotion_reason,
        "champion_pkl": str(champion_pkl_path),
        "node_weights": str(node_export_path),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train an OFI candidate football model (does not promote).")
    parser.add_argument("--sync", action="store_true", help="Download historical CSV datasets before training.")
    parser.add_argument("--test-start-date", default=None, help="Holdout start date YYYY-MM-DD (train strictly before).")
    parser.add_argument("--version", default=None, help="Optional candidate version tag.")
    args = parser.parse_args()
    result = run_training(
        sync_first=args.sync,
        version=args.version,
        test_start_date=args.test_start_date,
    )
    print(json.dumps(result, indent=2))
