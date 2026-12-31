"""
OFI Feature Engineering — Strict Pre-Match Chronological State Engine.

Single source of truth for OFI pre-match features used identically by:
  1. Python chronological training (`ofi_ml/train.py`)
  2. Python FastAPI inference (`ofi_ml/server.py`)
  3. Node serverless runtime (`api/_lib/ofi-runtime.js`, mirroring
     `build_feature_vector_from_profiles` line-for-line)

Never uses closing odds, live xG, or odds-derived xG.
"""

from __future__ import annotations

import math
import re
import unicodedata
from collections import defaultdict, deque
from datetime import datetime
from typing import Any, Deque, Dict, List, Optional, Tuple


FEATURE_NAMES = [
    "elo_diff",          # (home_elo + home_adv - away_elo) / 400
    "elo_sum",           # (home_elo + away_elo - 3000) / 400
    "home_gf_roll",      # home team pre-match rolling goals scored (shrunk)
    "home_ga_roll",      # home team pre-match rolling goals conceded (shrunk)
    "away_gf_roll",      # away team pre-match rolling goals scored (shrunk)
    "away_ga_roll",      # away team pre-match rolling goals conceded (shrunk)
    "exp_home_goals",    # Bayesian attack x defense rate (home)
    "exp_away_goals",    # Bayesian attack x defense rate (away)
    "exp_total_goals",   # sum of expected goals
    "exp_goal_diff",     # exp_home_goals - exp_away_goals
    "home_btts_roll",    # rolling BTTS rate of home team
    "away_btts_roll",    # rolling BTTS rate of away team
    "home_o15_roll",     # rolling Over 1.5 match rate of home team
    "away_o15_roll",     # rolling Over 1.5 match rate of away team
    "home_form_pts",     # rolling points/game (0..3)
    "away_form_pts",     # rolling points/game (0..3)
    "league_avg_goals",  # competition average goals/game
    "rest_diff",         # clamped rest advantage (days)
    "venue_elo_diff",    # (home_venue_elo + home_adv - away_venue_elo) / 400
    "gd_elo_diff",       # (home_gd_elo + home_adv - away_gd_elo) / 400
]

HOME_ELO_ADV = 55.0


def normalize_team(name: str) -> str:
    s = unicodedata.normalize("NFD", str(name or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.lower().replace("&", " and ")
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def compute_rest_days(last_date: Optional[str], match_date: Optional[str]) -> float:
    """Clamped days since team's previous match in [2, 14]; defaults to 7.0 if unavailable."""
    if not last_date or not match_date:
        return 7.0
    try:
        d1 = datetime.strptime(str(last_date)[:10], "%Y-%m-%d")
        d2 = datetime.strptime(str(match_date)[:10], "%Y-%m-%d")
        return float(max(2, min(14, (d2 - d1).days)))
    except ValueError:
        return 7.0


def compute_matches_in_window(
    recent_dates: Optional[List[str]],
    match_date: Optional[str],
    window_days: int = 14,
) -> float:
    """
    Strictly pre-match count of matches played in [match_date - window_days, match_date - 1d],
    clamped to [0, 6]. Identical in Python and Node (`computeMatchesInWindow`).
    """
    if not recent_dates or not match_date:
        return 0.0
    try:
        target = datetime.strptime(str(match_date)[:10], "%Y-%m-%d")
    except ValueError:
        return 0.0
    count = 0
    for raw in recent_dates:
        s = str(raw or "")[:10]
        if len(s) != 10:
            continue
        try:
            dt = datetime.strptime(s, "%Y-%m-%d")
        except ValueError:
            continue
        delta = (target - dt).days
        if 1 <= delta <= window_days:
            count += 1
    return float(min(6, count))


def extract_fatigue_vector(
    hc: Optional[Dict[str, Any]],
    ac: Optional[Dict[str, Any]],
    match_date: str = "",
) -> Dict[str, float]:
    """Return canonical pre-match fatigue features (rest days & 14-day match congestion)."""
    hc = hc or {}
    ac = ac or {}
    h_rest = compute_rest_days(hc.get("last_date"), match_date)
    a_rest = compute_rest_days(ac.get("last_date"), match_date)
    rest_diff = max(-6.0, min(6.0, h_rest - a_rest))
    h_m14 = compute_matches_in_window(hc.get("recent_dates"), match_date, 14)
    a_m14 = compute_matches_in_window(ac.get("recent_dates"), match_date, 14)
    m14_diff = max(-5.0, min(5.0, h_m14 - a_m14))
    return {
        "home_rest_days": h_rest,
        "away_rest_days": a_rest,
        "rest_diff": rest_diff,
        "home_matches_14d": h_m14,
        "away_matches_14d": a_m14,
        "matches_14d_diff": m14_diff,
    }


def build_feature_vector_from_profiles(
    hc: Optional[Dict[str, Any]],
    ac: Optional[Dict[str, Any]],
    lg_goals: float = 2.62,
    match_date: str = "",
    home_elo_adv: float = HOME_ELO_ADV,
) -> Tuple[List[float], Dict[str, Any]]:
    """
    Compute the canonical OFI pre-match feature vector from club profiles
    and league baseline. Identical in training, Python server, and Node runtime.
    """
    hc = hc or {}
    ac = ac or {}

    h_elo = float(hc.get("elo", 1500.0))
    a_elo = float(ac.get("elo", 1500.0))
    elo_diff = (h_elo + home_elo_adv - a_elo) / 400.0
    elo_sum = (h_elo + a_elo - 3000.0) / 400.0

    lg = float(lg_goals) if lg_goals is not None else 2.62
    half_lg = lg / 2.0

    # Rolling window sample sizes (0..12) for Bayesian shrinkage toward league prior
    h_n = float(hc.get("n_roll", min(12, int(hc.get("n", 0)))))
    a_n = float(ac.get("n_roll", min(12, int(ac.get("n", 0)))))
    h_w = h_n / (h_n + 4.0) if h_n > 0 else 0.0
    a_w = a_n / (a_n + 4.0) if a_n > 0 else 0.0

    h_gf_raw = float(hc["gf"]) if hc.get("gf") is not None else (half_lg * 1.08)
    h_ga_raw = float(hc["ga"]) if hc.get("ga") is not None else (half_lg * 0.92)
    a_gf_raw = float(ac["gf"]) if ac.get("gf") is not None else (half_lg * 0.94)
    a_ga_raw = float(ac["ga"]) if ac.get("ga") is not None else (half_lg * 1.06)

    h_gf = h_w * h_gf_raw + (1.0 - h_w) * (half_lg * 1.08)
    h_ga = h_w * h_ga_raw + (1.0 - h_w) * (half_lg * 0.92)
    a_gf = a_w * a_gf_raw + (1.0 - a_w) * (half_lg * 0.94)
    a_ga = a_w * a_ga_raw + (1.0 - a_w) * (half_lg * 1.06)

    exp_h = max(0.35, min(3.8, (h_gf * a_ga) / max(0.75, half_lg) * (1.05 + 0.14 * elo_diff)))
    exp_a = max(0.30, min(3.5, (a_gf * h_ga) / max(0.75, half_lg) * (0.95 - 0.14 * elo_diff)))

    h_btts = float(hc["btts"]) if hc.get("btts") is not None else 0.50
    a_btts = float(ac["btts"]) if ac.get("btts") is not None else 0.50
    h_o15 = float(hc["o15"]) if hc.get("o15") is not None else 0.72
    a_o15 = float(ac["o15"]) if ac.get("o15") is not None else 0.72
    h_pts = float(hc["pts"]) if hc.get("pts") is not None else 1.45
    a_pts = float(ac["pts"]) if ac.get("pts") is not None else 1.25

    fatigue = extract_fatigue_vector(hc, ac, match_date)
    h_rest = fatigue["home_rest_days"]
    a_rest = fatigue["away_rest_days"]
    rest_diff = fatigue["rest_diff"]

    h_venue_elo = float(hc["elo_home"]) if hc.get("elo_home") is not None else h_elo
    a_venue_elo = float(ac["elo_away"]) if ac.get("elo_away") is not None else a_elo
    venue_elo_diff = (h_venue_elo + home_elo_adv - a_venue_elo) / 400.0

    h_gd_elo = float(hc["elo_gd"]) if hc.get("elo_gd") is not None else h_elo
    a_gd_elo = float(ac["elo_gd"]) if ac.get("elo_gd") is not None else a_elo
    gd_elo_diff = (h_gd_elo + home_elo_adv - a_gd_elo) / 400.0

    vec = [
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
        h_btts,
        a_btts,
        h_o15,
        a_o15,
        h_pts,
        a_pts,
        lg,
        rest_diff,
        venue_elo_diff,
        gd_elo_diff,
    ]

    meta = {
        "home_elo": h_elo,
        "away_elo": a_elo,
        "exp_home_goals": exp_h,
        "exp_away_goals": exp_a,
        "home_corners": float(hc["crn"]) if hc.get("crn") is not None else 5.1,
        "away_corners": float(ac["crn"]) if ac.get("crn") is not None else 4.5,
        "home_cards": float(hc["crd"]) if hc.get("crd") is not None else 2.0,
        "away_cards": float(ac["crd"]) if ac.get("crd") is not None else 2.1,
        "home_samples": h_n,
        "away_samples": a_n,
        "home_rest_days": h_rest,
        "away_rest_days": a_rest,
        "rest_diff": rest_diff,
        "home_matches_14d": fatigue["home_matches_14d"],
        "away_matches_14d": fatigue["away_matches_14d"],
        "matches_14d_diff": fatigue["matches_14d_diff"],
    }
    return vec, meta


class ChronologicalStateTracker:
    """Maintains strictly pre-match team & league rolling statistics."""

    def __init__(self, k_factor: float = 22.0, home_elo_adv: float = HOME_ELO_ADV):
        self.k_factor = k_factor
        self.home_elo_adv = home_elo_adv
        self.elo: Dict[str, float] = defaultdict(lambda: 1500.0)
        self.elo_home: Dict[str, float] = defaultdict(lambda: 1500.0)
        self.elo_away: Dict[str, float] = defaultdict(lambda: 1500.0)
        self.elo_gd: Dict[str, float] = defaultdict(lambda: 1500.0)
        self.team_display: Dict[str, str] = {}
        self.team_country: Dict[str, str] = {}
        self.matches_played: Dict[str, int] = defaultdict(int)

        # Rolling match histories (max 12 recent games per team)
        self.gf_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=12))
        self.ga_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=12))
        self.btts_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=12))
        self.o15_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=12))
        self.pts_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=10))
        self.corners_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=10))
        self.cards_hist: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=10))
        self.last_date: Dict[str, str] = {}
        self.recent_dates: Dict[str, Deque[str]] = defaultdict(lambda: deque(maxlen=10))

        # League rolling baselines
        self.league_goals: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=400))
        self.league_corners: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=400))
        self.league_cards: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=400))

    def _mean(self, dq: Deque[float], fallback: float) -> float:
        if not dq:
            return fallback
        return sum(dq) / len(dq)

    def _team_profile_snapshot(self, team_key: str, default_pts: float) -> Dict[str, Any]:
        return {
            "elo": self.elo[team_key],
            "elo_home": self.elo_home[team_key],
            "elo_away": self.elo_away[team_key],
            "elo_gd": self.elo_gd[team_key],
            "n": self.matches_played[team_key],
            "n_roll": len(self.gf_hist[team_key]),
            "gf": self._mean(self.gf_hist[team_key], 0.0) if self.gf_hist[team_key] else None,
            "ga": self._mean(self.ga_hist[team_key], 0.0) if self.ga_hist[team_key] else None,
            "btts": self._mean(self.btts_hist[team_key], 0.50) if self.btts_hist[team_key] else None,
            "o15": self._mean(self.o15_hist[team_key], 0.72) if self.o15_hist[team_key] else None,
            "pts": self._mean(self.pts_hist[team_key], default_pts) if self.pts_hist[team_key] else None,
            "crn": self._mean(self.corners_hist[team_key], 4.8) if self.corners_hist[team_key] else None,
            "crd": self._mean(self.cards_hist[team_key], 2.0) if self.cards_hist[team_key] else None,
            "last_date": self.last_date.get(team_key, ""),
            "recent_dates": list(self.recent_dates[team_key]),
        }

    def extract_pre_match_features(
        self,
        home_team: str,
        away_team: str,
        league_key: str,
        match_date: str = "",
    ) -> Tuple[List[float], Dict[str, Any]]:
        hk = normalize_team(home_team)
        ak = normalize_team(away_team)
        lk = str(league_key or "GLOBAL").strip()
        lg_goals = self._mean(self.league_goals[lk], 2.62)

        hc = self._team_profile_snapshot(hk, 1.45)
        ac = self._team_profile_snapshot(ak, 1.25)
        return build_feature_vector_from_profiles(
            hc=hc,
            ac=ac,
            lg_goals=lg_goals,
            match_date=match_date,
            home_elo_adv=self.home_elo_adv,
        )

    def update_post_match(self, match: Dict[str, Any]) -> None:
        hk = normalize_team(match["home_team"])
        ak = normalize_team(match["away_team"])
        lk = str(match.get("division_code") or match.get("league") or "GLOBAL").strip()

        self.team_display[hk] = match["home_team"]
        self.team_display[ak] = match["away_team"]
        if match.get("country"):
            self.team_country[hk] = match["country"]
            self.team_country[ak] = match["country"]

        fthg = int(match["fthg"])
        ftag = int(match["ftag"])
        tot = fthg + ftag
        btts = 1.0 if (fthg > 0 and ftag > 0) else 0.0
        o15 = 1.0 if tot >= 2 else 0.0

        # Elo update with margin-of-victory multiplier
        h_elo = self.elo[hk]
        a_elo = self.elo[ak]
        exp_h_res = 1.0 / (1.0 + math.pow(10.0, -(h_elo + self.home_elo_adv - a_elo) / 400.0))
        if fthg > ftag:
            actual_h, h_pts, a_pts = 1.0, 3.0, 0.0
        elif fthg == ftag:
            actual_h, h_pts, a_pts = 0.5, 1.0, 1.0
        else:
            actual_h, h_pts, a_pts = 0.0, 0.0, 3.0

        mov = math.log(abs(fthg - ftag) + 1.0) * (2.2 / (abs(h_elo - a_elo) * 0.001 + 2.2))
        delta = self.k_factor * max(1.0, mov) * (actual_h - exp_h_res)
        self.elo[hk] = max(1100.0, min(2250.0, h_elo + delta))
        self.elo[ak] = max(1100.0, min(2250.0, a_elo - delta))

        # Venue-split Elo (home-only vs away-only rating)
        hv_elo = self.elo_home[hk]
        av_elo = self.elo_away[ak]
        exp_v = 1.0 / (1.0 + math.pow(10.0, -(hv_elo + self.home_elo_adv - av_elo) / 400.0))
        delta_v = 20.0 * (actual_h - exp_v)
        self.elo_home[hk] = max(1100.0, min(2250.0, hv_elo + delta_v))
        self.elo_away[ak] = max(1100.0, min(2250.0, av_elo - delta_v))

        # Goal-difference weighted Elo
        hgd_elo = self.elo_gd[hk]
        agd_elo = self.elo_gd[ak]
        exp_gd = 1.0 / (1.0 + math.pow(10.0, -(hgd_elo + self.home_elo_adv - agd_elo) / 400.0))
        gd_mult = math.log(abs(fthg - ftag) + 1.0) + 1.0
        delta_gd = 24.0 * gd_mult * (actual_h - exp_gd)
        self.elo_gd[hk] = max(1100.0, min(2250.0, hgd_elo + delta_gd))
        self.elo_gd[ak] = max(1100.0, min(2250.0, agd_elo - delta_gd))

        self.matches_played[hk] += 1
        self.matches_played[ak] += 1
        self.gf_hist[hk].append(float(fthg))
        self.ga_hist[hk].append(float(ftag))
        self.gf_hist[ak].append(float(ftag))
        self.ga_hist[ak].append(float(fthg))
        self.btts_hist[hk].append(btts)
        self.btts_hist[ak].append(btts)
        self.o15_hist[hk].append(o15)
        self.o15_hist[ak].append(o15)
        self.pts_hist[hk].append(h_pts)
        self.pts_hist[ak].append(a_pts)
        self.league_goals[lk].append(float(tot))

        if match.get("hc") is not None:
            self.corners_hist[hk].append(float(match["hc"]))
        if match.get("ac") is not None:
            self.corners_hist[ak].append(float(match["ac"]))
        if match.get("hc") is not None and match.get("ac") is not None:
            self.league_corners[lk].append(float(match["hc"]) + float(match["ac"]))

        if match.get("hy") is not None:
            self.cards_hist[hk].append(float(match["hy"]) + 2.0 * float(match.get("hr") or 0.0))
        if match.get("ay") is not None:
            self.cards_hist[ak].append(float(match["ay"]) + 2.0 * float(match.get("ar") or 0.0))

        if match.get("match_date"):
            d_str = str(match["match_date"])[:10]
            self.last_date[hk] = d_str
            self.last_date[ak] = d_str
            self.recent_dates[hk].append(d_str)
            self.recent_dates[ak].append(d_str)

    def export_club_profiles(self, min_matches: int = 4) -> Dict[str, Any]:
        clubs = {}
        for k, n in self.matches_played.items():
            if n < min_matches:
                continue
            clubs[k] = {
                "name": self.team_display.get(k, k),
                "country": self.team_country.get(k, ""),
                "elo": round(self.elo[k], 3),
                "elo_home": round(self.elo_home[k], 3),
                "elo_away": round(self.elo_away[k], 3),
                "elo_gd": round(self.elo_gd[k], 3),
                "n": int(n),
                "n_roll": int(len(self.gf_hist[k])),
                "gf": round(self._mean(self.gf_hist[k], 1.3), 6),
                "ga": round(self._mean(self.ga_hist[k], 1.25), 6),
                "btts": round(self._mean(self.btts_hist[k], 0.5), 6),
                "o15": round(self._mean(self.o15_hist[k], 0.72), 6),
                "pts": round(self._mean(self.pts_hist[k], 1.35), 6),
                "crn": round(self._mean(self.corners_hist[k], 4.8), 2) if self.corners_hist[k] else None,
                "crd": round(self._mean(self.cards_hist[k], 2.0), 2) if self.cards_hist[k] else None,
                "last_date": self.last_date.get(k, ""),
                "recent_dates": list(self.recent_dates[k]),
            }
        return clubs

    def export_league_priors(self) -> Dict[str, Any]:
        priors = {}
        for lk, dq in self.league_goals.items():
            if not dq:
                continue
            priors[lk] = {
                "avg_goals": round(sum(dq) / len(dq), 6),
                "avg_corners": round(self._mean(self.league_corners[lk], 9.6), 2) if self.league_corners[lk] else None,
                "samples": len(dq),
            }
        return priors
