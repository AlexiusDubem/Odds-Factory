"""
OFI Feature Engineering — Strict Pre-Match Chronological State Engine.

Computes Elo ratings, rolling home/away offensive & defensive strength, corner/card
tempos, and league priors strictly BEFORE each match kickoff so zero future
outcome leakage ever enters training features.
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
    "home_gf_roll",      # home team pre-match rolling goals scored
    "home_ga_roll",      # home team pre-match rolling goals conceded
    "away_gf_roll",      # away team pre-match rolling goals scored
    "away_ga_roll",      # away team pre-match rolling goals conceded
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
]


def normalize_team(name: str) -> str:
    s = unicodedata.normalize("NFD", str(name or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.lower().replace("&", " and ")
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


class ChronologicalStateTracker:
    """Maintains strictly pre-match team & league rolling statistics."""

    def __init__(self, k_factor: float = 22.0, home_elo_adv: float = 55.0):
        self.k_factor = k_factor
        self.home_elo_adv = home_elo_adv
        self.elo: Dict[str, float] = defaultdict(lambda: 1500.0)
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

        # League rolling baselines
        self.league_goals: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=400))
        self.league_corners: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=400))
        self.league_cards: Dict[str, Deque[float]] = defaultdict(lambda: deque(maxlen=400))

    def _mean(self, dq: Deque[float], fallback: float) -> float:
        if not dq:
            return fallback
        return sum(dq) / len(dq)

    def _rest_days(self, team_key: str, match_date: str) -> float:
        prev = self.last_date.get(team_key)
        if not prev or not match_date:
            return 7.0
        try:
            d1 = datetime.strptime(prev[:10], "%Y-%m-%d")
            d2 = datetime.strptime(match_date[:10], "%Y-%m-%d")
            return float(max(2, min(14, (d2 - d1).days)))
        except ValueError:
            return 7.0

    def extract_pre_match_features(
        self,
        home_team: str,
        away_team: str,
        league_key: str,
        match_date: str = "",
    ) -> Tuple[List[float], Dict[str, float]]:
        hk = normalize_team(home_team)
        ak = normalize_team(away_team)
        lk = str(league_key or "GLOBAL").strip()

        h_elo = self.elo[hk]
        a_elo = self.elo[ak]
        elo_diff = (h_elo + self.home_elo_adv - a_elo) / 400.0
        elo_sum = (h_elo + a_elo - 3000.0) / 400.0

        lg_goals = self._mean(self.league_goals[lk], 2.62)
        half_lg = lg_goals / 2.0

        # Regress rolling rates slightly toward league baseline when sample is small
        h_n = len(self.gf_hist[hk])
        a_n = len(self.gf_hist[ak])
        h_w = h_n / (h_n + 4.0)
        a_w = a_n / (a_n + 4.0)

        h_gf = h_w * self._mean(self.gf_hist[hk], half_lg * 1.08) + (1.0 - h_w) * (half_lg * 1.08)
        h_ga = h_w * self._mean(self.ga_hist[hk], half_lg * 0.92) + (1.0 - h_w) * (half_lg * 0.92)
        a_gf = a_w * self._mean(self.gf_hist[ak], half_lg * 0.94) + (1.0 - a_w) * (half_lg * 0.94)
        a_ga = a_w * self._mean(self.ga_hist[ak], half_lg * 1.06) + (1.0 - a_w) * (half_lg * 1.06)

        exp_h = max(0.35, min(3.8, (h_gf * a_ga) / max(0.75, half_lg) * (1.05 + 0.14 * elo_diff)))
        exp_a = max(0.30, min(3.5, (a_gf * h_ga) / max(0.75, half_lg) * (0.95 - 0.14 * elo_diff)))

        h_btts = self._mean(self.btts_hist[hk], 0.50)
        a_btts = self._mean(self.btts_hist[ak], 0.50)
        h_o15 = self._mean(self.o15_hist[hk], 0.72)
        a_o15 = self._mean(self.o15_hist[ak], 0.72)
        h_pts = self._mean(self.pts_hist[hk], 1.45)
        a_pts = self._mean(self.pts_hist[ak], 1.25)

        h_rest = self._rest_days(hk, match_date)
        a_rest = self._rest_days(ak, match_date)
        rest_diff = max(-6.0, min(6.0, h_rest - a_rest))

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
            lg_goals,
            rest_diff,
        ]

        meta = {
            "home_elo": h_elo,
            "away_elo": a_elo,
            "exp_home_goals": exp_h,
            "exp_away_goals": exp_a,
            "home_corners": self._mean(self.corners_hist[hk], 5.1),
            "away_corners": self._mean(self.corners_hist[ak], 4.5),
            "home_cards": self._mean(self.cards_hist[hk], 2.0),
            "away_cards": self._mean(self.cards_hist[ak], 2.1),
            "home_samples": float(h_n),
            "away_samples": float(a_n),
        }
        return vec, meta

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
            self.last_date[hk] = str(match["match_date"])
            self.last_date[ak] = str(match["match_date"])

    def export_club_profiles(self, min_matches: int = 4) -> Dict[str, Any]:
        clubs = {}
        for k, n in self.matches_played.items():
            if n < min_matches:
                continue
            clubs[k] = {
                "name": self.team_display.get(k, k),
                "country": self.team_country.get(k, ""),
                "elo": round(self.elo[k], 1),
                "n": int(n),
                "gf": round(self._mean(self.gf_hist[k], 1.3), 3),
                "ga": round(self._mean(self.ga_hist[k], 1.25), 3),
                "btts": round(self._mean(self.btts_hist[k], 0.5), 3),
                "o15": round(self._mean(self.o15_hist[k], 0.72), 3),
                "pts": round(self._mean(self.pts_hist[k], 1.35), 3),
                "crn": round(self._mean(self.corners_hist[k], 4.8), 2),
                "crd": round(self._mean(self.cards_hist[k], 2.0), 2),
            }
        return clubs

    def export_league_priors(self) -> Dict[str, Any]:
        priors = {}
        for lk, dq in self.league_goals.items():
            if not dq:
                continue
            priors[lk] = {
                "avg_goals": round(sum(dq) / len(dq), 3),
                "avg_corners": round(self._mean(self.league_corners[lk], 9.6), 2),
                "samples": len(dq),
            }
        return priors
