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
from .features import FEATURE_NAMES
from .train import CHAMPION_PKL, LIVE_PROFILES_PATH, predict_from_bundle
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
    match_date: Optional[str] = None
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


def _load_live_profiles() -> Optional[Dict[str, Any]]:
    if LIVE_PROFILES_PATH.exists():
        try:
            import json
            return json.loads(LIVE_PROFILES_PATH.read_text(encoding="utf-8"))
        except Exception:
            return None
    return None


def _score_fixture(req: FixtureRequest, bundle: Dict[str, Any]) -> Dict[str, Any]:
    live_profiles = _load_live_profiles()
    pred = predict_from_bundle(
        bundle=bundle,
        home_team=req.home_team,
        away_team=req.away_team,
        league_key=str(req.division_code or req.league or "GLOBAL"),
        match_date=str(req.match_date or ""),
        clubs_override=live_profiles.get("clubs") if live_profiles else None,
        leagues_override=live_profiles.get("leagues") if live_profiles else None,
    )
    return {
        "fixture_id": req.fixture_id,
        **pred,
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
