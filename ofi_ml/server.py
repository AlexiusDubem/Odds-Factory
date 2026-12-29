"""
OFI FastAPI Server — Multi-Tenant Football Intelligence & Continuous Learning API.

Run locally:
    uvicorn ofi_ml.server:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import os
import pickle
from typing import Any, Dict, List, Optional

import numpy as np
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from .continuous_learning import record_settled_outcomes, retrain_champion_if_improved
from .features import FEATURE_NAMES, normalize_team
from .train import CHAMPION_PKL, run_training
from .web_scraper import scrape_match_context

app = FastAPI(
    title="Odds Factory Intelligence (OFI) API",
    version="1.0.0",
    description="Proprietary calibrated football prediction, audit, and continuous-learning engine.",
)

_BUNDLE: Optional[Dict[str, Any]] = None
_API_USAGE: Dict[str, int] = {}


def _load_bundle() -> Dict[str, Any]:
    global _BUNDLE
    if _BUNDLE is not None:
        return _BUNDLE
    if not CHAMPION_PKL.exists():
        retrain_champion_if_improved(promote=True)
    with open(CHAMPION_PKL, "rb") as f:
        _BUNDLE = pickle.load(f)
    return _BUNDLE


def _verify_api_key(
    x_api_key: Optional[str] = Header(default=None),
    authorization: Optional[str] = Header(default=None),
) -> str:
    configured_raw = os.getenv("OFI_API_KEYS", "ofi_dev_default_key")
    valid_keys = {k.strip() for k in configured_raw.split(",") if k.strip()}
    token = x_api_key
    if not token and authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    if valid_keys and token not in valid_keys:
        raise HTTPException(status_code=401, detail="Invalid or missing OFI API key")
    key_id = token or "anonymous"
    _API_USAGE[key_id] = _API_USAGE.get(key_id, 0) + 1
    return key_id


class FixtureRequest(BaseModel):
    fixture_id: str = "fixture"
    home_team: str
    away_team: str
    league: str = "Global"
    division_code: Optional[str] = None
    odds_home: Optional[float] = None
    odds_draw: Optional[float] = None
    odds_away: Optional[float] = None
    odds_o15: Optional[float] = None
    odds_o25: Optional[float] = None
    odds_btts: Optional[float] = None


class BatchRequest(BaseModel):
    fixtures: List[FixtureRequest]


class SettledItem(BaseModel):
    prediction_id: Optional[str] = None
    fixture_id: str
    match_date: Optional[str] = None
    league: str = "Global"
    country: str = "International"
    home_team: str
    away_team: str
    market: str
    odds: float = 1.5
    predicted_prob: float = 0.65
    actual_outcome: int = Field(..., description="1=won, 0=lost, -1=void")
    home_goals: Optional[int] = None
    away_goals: Optional[int] = None
    model_version: Optional[str] = None


class LearnBatchRequest(BaseModel):
    items: List[SettledItem]
    trigger_retrain: bool = False


class ScrapeMatchRequest(BaseModel):
    home_team: str
    away_team: str
    league: str = ""


def _score_fixture(req: FixtureRequest, bundle: Dict[str, Any]) -> Dict[str, Any]:
    clubs = bundle.get("tracker_clubs", {})
    priors = bundle.get("league_priors", {})

    hk = normalize_team(req.home_team)
    ak = normalize_team(req.away_team)
    hc = clubs.get(hk, {})
    ac = clubs.get(ak, {})
    lk = str(req.division_code or req.league or "GLOBAL")
    lg = priors.get(lk, {}).get("avg_goals", 2.62)
    half_lg = lg / 2.0

    h_elo = float(hc.get("elo", 1500.0))
    a_elo = float(ac.get("elo", 1500.0))
    elo_diff = (h_elo + 55.0 - a_elo) / 400.0
    elo_sum = (h_elo + a_elo - 3000.0) / 400.0
    h_gf = float(hc.get("gf", half_lg * 1.08))
    h_ga = float(hc.get("ga", half_lg * 0.92))
    a_gf = float(ac.get("gf", half_lg * 0.94))
    a_ga = float(ac.get("ga", half_lg * 1.06))

    exp_h = max(0.35, min(3.8, (h_gf * a_ga) / max(0.75, half_lg) * (1.05 + 0.14 * elo_diff)))
    exp_a = max(0.30, min(3.5, (a_gf * h_ga) / max(0.75, half_lg) * (0.95 - 0.14 * elo_diff)))

    vec = np.asarray(
        [[
            elo_diff,
            elo_sum,
            h_gf,
            h_ga,
            a_gf,
            a_ga,
            exp_h,
            exp_a,
            exp_h + exp_a,
            exp_h - exp_a,
            float(hc.get("btts", 0.5)),
            float(ac.get("btts", 0.5)),
            float(hc.get("o15", 0.72)),
            float(ac.get("o15", 0.72)),
            float(hc.get("pts", 1.45)),
            float(ac.get("pts", 1.25)),
            float(lg),
            0.0,
        ]],
        dtype=np.float64,
    )

    scaler = bundle["scaler"]
    vec_s = scaler.transform(vec)
    p1x2 = 0.45 * bundle["lr_1x2"].predict_proba(vec_s)[0] + 0.55 * bundle["gb_1x2"].predict_proba(vec)[0]
    p1x2 = p1x2 / p1x2.sum()

    probs: Dict[str, float] = {
        "home_win": round(float(p1x2[0]), 4),
        "draw": round(float(p1x2[1]), 4),
        "away_win": round(float(p1x2[2]), 4),
        "dc_1x": round(float(p1x2[0] + p1x2[1]), 4),
        "dc_x2": round(float(p1x2[1] + p1x2[2]), 4),
        "dc_12": round(float(p1x2[0] + p1x2[2]), 4),
    }

    for head_name, head in bundle["heads"].items():
        p = 0.45 * float(head["lr"].predict_proba(vec_s)[0, 1]) + 0.55 * float(head["gb"].predict_proba(vec)[0, 1])
        probs[head_name] = round(max(0.01, min(0.99, p)), 4)

    return {
        "fixture_id": req.fixture_id,
        "engine": "OFI",
        "version": bundle["version"],
        "home_team": req.home_team,
        "away_team": req.away_team,
        "league": req.league,
        "home_elo": h_elo,
        "away_elo": a_elo,
        "expected_goals_home": round(exp_h, 2),
        "expected_goals_away": round(exp_a, 2),
        "expected_total_goals": round(exp_h + exp_a, 2),
        "projected_corners": round(float(hc.get("crn", 5.0)) + float(ac.get("crn", 4.6)), 1),
        "projected_cards": round(float(hc.get("crd", 2.0)) + float(ac.get("crd", 2.1)), 1),
        "known_clubs_matched": bool(hc and ac),
        "probabilities": probs,
    }


@app.get("/v1/health")
def health() -> Dict[str, Any]:
    bundle = _load_bundle()
    return {
        "status": "ok",
        "engine": "OFI",
        "version": bundle["version"],
        "clubs_indexed": len(bundle.get("tracker_clubs", {})),
        "features": len(FEATURE_NAMES),
    }


@app.get("/v1/models/status")
def model_status(_api_key: str = Depends(_verify_api_key)) -> Dict[str, Any]:
    bundle = _load_bundle()
    return {
        "version": bundle["version"],
        "trained_at": bundle["trained_at"],
        "metrics": bundle["metrics"],
        "clubs_indexed": len(bundle.get("tracker_clubs", {})),
        "api_usage": _API_USAGE,
    }


@app.post("/v1/predictions/analyze")
def analyze_fixture(req: FixtureRequest, _api_key: str = Depends(_verify_api_key)) -> Dict[str, Any]:
    bundle = _load_bundle()
    return _score_fixture(req, bundle)


@app.post("/v1/predictions/batch")
def analyze_batch(req: BatchRequest, _api_key: str = Depends(_verify_api_key)) -> Dict[str, Any]:
    bundle = _load_bundle()
    return {
        "engine": "OFI",
        "version": bundle["version"],
        "results": [_score_fixture(f, bundle) for f in req.fixtures],
    }


@app.post("/v1/learn/settle")
def settle_learning(req: LearnBatchRequest, _api_key: str = Depends(_verify_api_key)) -> Dict[str, Any]:
    global _BUNDLE
    res = record_settled_outcomes([i.model_dump() for i in req.items])
    retrain_info = None
    if req.trigger_retrain:
        retrain_info = retrain_champion_if_improved()
        _BUNDLE = None
    return {"success": True, "settlement": res, "retrain": retrain_info}


@app.post("/v1/scrape/match")
def scrape_match(req: ScrapeMatchRequest, _api_key: str = Depends(_verify_api_key)) -> Dict[str, Any]:
    return scrape_match_context(req.home_team, req.away_team, req.league)
