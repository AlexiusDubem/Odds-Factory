"""
OFI Model Training & Chronological Evaluation Pipeline.

Trains specialist calibrated football models strictly on chronological pre-match
features (zero future leakage), evaluates out-of-sample Log Loss & Brier Score,
saves the Python champion bundle (ofi_champion.pkl), and exports compact
runtime weights (api/_lib/ofi_model_weights.json) for ultra-fast Node inference.
"""

from __future__ import annotations

import argparse
import json
import pickle
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss
from sklearn.preprocessing import StandardScaler

from .data_loader import init_db, load_matches_chronological, sync_historical_warehouse
from .features import FEATURE_NAMES, ChronologicalStateTracker

BASE_DIR = Path(__file__).resolve().parent
ARTIFACTS_DIR = BASE_DIR / "artifacts"
CHAMPION_PKL = ARTIFACTS_DIR / "ofi_champion.pkl"
NODE_EXPORT_PATH = BASE_DIR.parent / "api" / "_lib" / "ofi_model_weights.json"


def _build_dataset(matches: List[Dict[str, Any]]) -> Tuple[np.ndarray, Dict[str, np.ndarray], ChronologicalStateTracker]:
    tracker = ChronologicalStateTracker()
    X_rows: List[List[float]] = []
    y_1x2: List[int] = []   # 0=Home, 1=Draw, 2=Away
    y_o05: List[int] = []
    y_o15: List[int] = []
    y_o25: List[int] = []
    y_o35: List[int] = []
    y_btts: List[int] = []
    y_ht05: List[int] = []
    valid_ht_mask: List[bool] = []

    for m in matches:
        vec, meta = tracker.extract_pre_match_features(
            m["home_team"],
            m["away_team"],
            str(m.get("division_code") or m.get("league") or "GLOBAL"),
            str(m.get("match_date") or ""),
        )

        # Warm-up burn-in: only evaluate once both teams have >=3 historical appearances
        if meta["home_samples"] >= 3 and meta["away_samples"] >= 3:
            hg = int(m["fthg"])
            ag = int(m["ftag"])
            tot = hg + ag
            X_rows.append(vec)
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
    return X, labels, tracker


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

    gb = HistGradientBoostingClassifier(
        max_iter=140,
        max_depth=4,
        learning_rate=0.05,
        min_samples_leaf=45,
        random_state=42,
    )
    gb.fit(X_train, y_train)

    p_lr = lr.predict_proba(X_te_s)[:, 1]
    p_gb = gb.predict_proba(X_test)[:, 1]
    p_ens = np.clip(0.45 * p_lr + 0.55 * p_gb, 0.01, 0.99)

    return {
        "lr": lr,
        "gb": gb,
        "weights": [round(float(w), 6) for w in lr.coef_[0]],
        "bias": round(float(lr.intercept_[0]), 6),
        "brier": round(float(brier_score_loss(y_test, p_ens)), 5),
        "logloss": round(float(log_loss(y_test, p_ens)), 5),
    }


def run_training(sync_first: bool = False, version: Optional[str] = None) -> Dict[str, Any]:
    if sync_first:
        sync_stats = sync_historical_warehouse()
        print(f"[OFI Warehouse Sync] {sync_stats}")

    matches = load_matches_chronological()
    if len(matches) < 500:
        sync_stats = sync_historical_warehouse()
        print(f"[OFI Initial Warehouse Sync] {sync_stats}")
        matches = load_matches_chronological()

    X, labels, tracker = _build_dataset(matches)
    n_samples = len(X)
    if n_samples < 300:
        raise RuntimeError(f"Insufficient training samples after warm-up: {n_samples}")

    split = int(n_samples * 0.8)
    X_train, X_test = X[:split], X[split:]

    scaler = StandardScaler()
    scaler.fit(X_train)
    X_tr_s = scaler.transform(X_train)
    X_te_s = scaler.transform(X_test)

    # 1) Multi-class 1X2 Outcome head
    y1x2_tr, y1x2_te = labels["res_1x2"][:split], labels["res_1x2"][split:]
    lr_1x2 = LogisticRegression(C=0.5, max_iter=700)
    lr_1x2.fit(X_tr_s, y1x2_tr)
    gb_1x2 = HistGradientBoostingClassifier(
        max_iter=160,
        max_depth=4,
        learning_rate=0.05,
        min_samples_leaf=50,
        random_state=42,
    )
    gb_1x2.fit(X_train, y1x2_tr)
    p1x2_ens = np.clip(0.45 * lr_1x2.predict_proba(X_te_s) + 0.55 * gb_1x2.predict_proba(X_test), 0.01, 0.98)
    p1x2_ens /= p1x2_ens.sum(axis=1, keepdims=True)
    acc_1x2 = float(accuracy_score(y1x2_te, np.argmax(p1x2_ens, axis=1)))
    ll_1x2 = float(log_loss(y1x2_te, p1x2_ens))
    # Multi-class Brier average across 3 classes
    y1x2_oh = np.eye(3)[y1x2_te]
    brier_1x2 = float(np.mean(np.sum((p1x2_ens - y1x2_oh) ** 2, axis=1)))

    # 2) Binary Goal & BTTS specialist heads
    heads = {}
    for name in ["o05", "o15", "o25", "o35", "btts"]:
        heads[name] = _train_binary_head(
            X_train, labels[name][:split], X_test, labels[name][split:], scaler
        )

    # 3) First-Half Over 0.5 head (using matches with recorded HT scores)
    ht_mask = labels["valid_ht"]
    X_ht = X[ht_mask]
    y_ht = labels["ht_o05"][ht_mask]
    if len(X_ht) >= 200:
        ht_split = int(len(X_ht) * 0.8)
        heads["ht_o05"] = _train_binary_head(
            X_ht[:ht_split], y_ht[:ht_split], X_ht[ht_split:], y_ht[ht_split:], scaler
        )

    trained_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    model_version = version or f"ofi-v1.{datetime.now(timezone.utc).strftime('%Y%m%d%H%M')}"

    metrics = {
        "version": model_version,
        "trained_at": trained_at,
        "raw_matches": len(matches),
        "training_samples": int(n_samples),
        "holdout_samples": int(len(X_test)),
        "acc_1x2": round(acc_1x2, 4),
        "logloss_1x2": round(ll_1x2, 4),
        "brier_1x2": round(brier_1x2, 4),
        "brier_o05": heads["o05"]["brier"],
        "brier_o15": heads["o15"]["brier"],
        "brier_o25": heads["o25"]["brier"],
        "brier_o35": heads["o35"]["brier"],
        "brier_btts": heads["btts"]["brier"],
        "brier_ht_o05": heads.get("ht_o05", {}).get("brier"),
    }

    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
    champion_bundle = {
        "version": model_version,
        "trained_at": trained_at,
        "feature_names": FEATURE_NAMES,
        "scaler": scaler,
        "lr_1x2": lr_1x2,
        "gb_1x2": gb_1x2,
        "heads": {k: {"lr": v["lr"], "gb": v["gb"]} for k, v in heads.items()},
        "tracker_clubs": tracker.export_club_profiles(min_matches=4),
        "league_priors": tracker.export_league_priors(),
        "metrics": metrics,
    }
    with open(CHAMPION_PKL, "wb") as f:
        pickle.dump(champion_bundle, f)

    # Export pure-JSON weights & calibrated global Elo/team profiles for Node Vercel runtime
    node_export = {
        "version": model_version,
        "trained_at": trained_at,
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
        "leagues": tracker.export_league_priors(),
        "clubs": tracker.export_club_profiles(min_matches=5),
    }

    NODE_EXPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(NODE_EXPORT_PATH, "w", encoding="utf-8") as f:
        json.dump(node_export, f, separators=(",", ":"))

    # Log to SQLite model_registry
    conn = init_db()
    conn.execute("UPDATE model_registry SET is_champion = 0")
    conn.execute(
        """
        INSERT OR REPLACE INTO model_registry (
            version, trained_at, sample_count, brier_1x2, logloss_1x2,
            brier_o15, brier_o25, brier_btts, is_champion, metrics_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        """,
        (
            model_version,
            trained_at,
            n_samples,
            metrics["brier_1x2"],
            metrics["logloss_1x2"],
            metrics["brier_o15"],
            metrics["brier_o25"],
            metrics["brier_btts"],
            json.dumps(metrics),
        ),
    )
    conn.commit()
    conn.close()

    return metrics


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train OFI proprietary football models.")
    parser.add_argument("--sync", action="store_true", help="Download historical CSV datasets before training.")
    args = parser.parse_args()
    result = run_training(sync_first=args.sync)
    print(json.dumps(result, indent=2))
