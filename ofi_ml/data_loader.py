"""
OFI Data Loader — Historical Football Match Warehouse (SQLite).

Downloads public historical match CSVs across European & Global club divisions
(including goals, half-time scores, shots, corners, cards, and odds) and stores
them chronologically in SQLite with strict deduplication and provenance.
"""

from __future__ import annotations

import csv
import io
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "ofi_warehouse.db"

# Major & secondary European seasons (FTHG/FTAG + shots/corners/cards + odds)
EUROPEAN_SEASONS = ["2526", "2425", "2324", "2223"]
EUROPEAN_DIVISIONS = {
    "E0": ("England", "Premier League"),
    "E1": ("England", "Championship"),
    "E2": ("England", "League One"),
    "SP1": ("Spain", "La Liga"),
    "SP2": ("Spain", "Segunda Division"),
    "I1": ("Italy", "Serie A"),
    "I2": ("Italy", "Serie B"),
    "D1": ("Germany", "Bundesliga"),
    "D2": ("Germany", "2. Bundesliga"),
    "F1": ("France", "Ligue 1"),
    "F2": ("France", "Ligue 2"),
    "N1": ("Netherlands", "Eredivisie"),
    "P1": ("Portugal", "Primeira Liga"),
    "B1": ("Belgium", "Pro League"),
    "T1": ("Turkey", "Super Lig"),
    "SC0": ("Scotland", "Premiership"),
    "G1": ("Greece", "Super League"),
}

# Worldwide extra leagues (multi-season cumulative files on football-data.co.uk/new)
GLOBAL_NEW_LEAGUES = {
    "ARG": ("Argentina", "Liga Profesional"),
    "AUT": ("Austria", "Bundesliga"),
    "BRA": ("Brazil", "Serie A"),
    "CHN": ("China", "Super League"),
    "DNK": ("Denmark", "Superliga"),
    "FIN": ("Finland", "Veikkausliiga"),
    "IRL": ("Ireland", "Premier Division"),
    "JPN": ("Japan", "J1 League"),
    "MEX": ("Mexico", "Liga MX"),
    "NOR": ("Norway", "Eliteserien"),
    "POL": ("Poland", "Ekstraklasa"),
    "ROU": ("Romania", "Liga 1"),
    "RUS": ("Russia", "Premier League"),
    "SWE": ("Sweden", "Allsvenskan"),
    "SWZ": ("Switzerland", "Super League"),
    "USA": ("USA", "MLS"),
}

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) OddsFactory-OFI/1.0"
}


def init_db(db_path: Path = DB_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS matches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            match_date TEXT NOT NULL,
            country TEXT NOT NULL,
            league TEXT NOT NULL,
            division_code TEXT NOT NULL,
            home_team TEXT NOT NULL,
            away_team TEXT NOT NULL,
            fthg INTEGER NOT NULL,
            ftag INTEGER NOT NULL,
            hthg INTEGER,
            htag INTEGER,
            hs REAL,
            as_ REAL,
            hst REAL,
            ast REAL,
            hc REAL,
            ac REAL,
            hy REAL,
            ay REAL,
            hr REAL,
            ar REAL,
            odds_h REAL,
            odds_d REAL,
            odds_a REAL,
            odds_o25 REAL,
            odds_u25 REAL,
            source TEXT NOT NULL,
            UNIQUE(match_date, division_code, home_team, away_team)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS settled_predictions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            prediction_id TEXT UNIQUE,
            fixture_id TEXT,
            match_date TEXT,
            league TEXT,
            home_team TEXT,
            away_team TEXT,
            market TEXT,
            odds REAL,
            predicted_prob REAL,
            actual_outcome INTEGER, -- 1 = won, 0 = lost, -1 = void
            home_goals INTEGER,
            away_goals INTEGER,
            error_category TEXT,
            error_note TEXT,
            model_version TEXT,
            settled_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS model_registry (
            version TEXT PRIMARY KEY,
            trained_at TEXT,
            sample_count INTEGER,
            brier_1x2 REAL,
            logloss_1x2 REAL,
            brier_o15 REAL,
            brier_o25 REAL,
            brier_btts REAL,
            is_champion INTEGER DEFAULT 0,
            metrics_json TEXT
        )
        """
    )
    conn.commit()
    return conn


def _parse_date(raw: str) -> Optional[str]:
    raw = (raw or "").strip()
    if not raw:
        return None
    for fmt in ("%d/%m/%Y", "%d/%m/%y", "%Y-%m-%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(raw, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def _to_int(val: Any) -> Optional[int]:
    try:
        s = str(val or "").strip()
        if not s:
            return None
        return int(float(s))
    except (ValueError, TypeError):
        return None


def _to_float(val: Any) -> Optional[float]:
    try:
        s = str(val or "").strip()
        if not s:
            return None
        f = float(s)
        return f if f > 0 else None
    except (ValueError, TypeError):
        return None


def _pick_odds(row: Dict[str, str], keys: List[str]) -> Optional[float]:
    for k in keys:
        v = _to_float(row.get(k))
        if v and v > 1.01:
            return v
    return None


def _ingest_csv_text(
    conn: sqlite3.Connection,
    csv_text: str,
    country: str,
    league: str,
    div_code: str,
    source: str,
) -> int:
    reader = csv.DictReader(io.StringIO(csv_text))
    rows_to_insert = []
    for raw_row in reader:
        # Clean BOM keys if present
        row = {str(k).lstrip("\ufeff").strip(): v for k, v in raw_row.items() if k}
        m_date = _parse_date(row.get("Date", ""))
        home = (row.get("HomeTeam") or row.get("Home") or "").strip()
        away = (row.get("AwayTeam") or row.get("Away") or "").strip()
        fthg = _to_int(row.get("FTHG") or row.get("HG"))
        ftag = _to_int(row.get("FTAG") or row.get("AG"))
        if not m_date or not home or not away or fthg is None or ftag is None:
            continue

        rows_to_insert.append(
            (
                m_date,
                country,
                league,
                div_code,
                home,
                away,
                fthg,
                ftag,
                _to_int(row.get("HTHG")),
                _to_int(row.get("HTAG")),
                _to_float(row.get("HS")),
                _to_float(row.get("AS")),
                _to_float(row.get("HST")),
                _to_float(row.get("AST")),
                _to_float(row.get("HC")),
                _to_float(row.get("AC")),
                _to_float(row.get("HY")),
                _to_float(row.get("AY")),
                _to_float(row.get("HR")),
                _to_float(row.get("AR")),
                _pick_odds(row, ["AvgH", "B365H", "PSH", "MaxH"]),
                _pick_odds(row, ["AvgD", "B365D", "PSD", "MaxD"]),
                _pick_odds(row, ["AvgA", "B365A", "PSA", "MaxA"]),
                _pick_odds(row, ["Avg>2.5", "B365>2.5", "P>2.5"]),
                _pick_odds(row, ["Avg<2.5", "B365<2.5", "P<2.5"]),
                source,
            )
        )

    if not rows_to_insert:
        return 0

    before = conn.total_changes
    conn.executemany(
        """
        INSERT OR IGNORE INTO matches (
            match_date, country, league, division_code, home_team, away_team,
            fthg, ftag, hthg, htag, hs, as_, hst, ast, hc, ac, hy, ay, hr, ar,
            odds_h, odds_d, odds_a, odds_o25, odds_u25, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        rows_to_insert,
    )
    conn.commit()
    return conn.total_changes - before


def sync_historical_warehouse(
    seasons: List[str] = EUROPEAN_SEASONS,
    include_global_new: bool = True,
    timeout: int = 12,
) -> Dict[str, Any]:
    """Download public historical match CSVs across European and global divisions."""
    conn = init_db()
    added = 0
    files_ok = 0
    files_failed = 0

    session = requests.Session()
    session.headers.update(HEADERS)

    for season in seasons:
        for div_code, (country, league) in EUROPEAN_DIVISIONS.items():
            url = f"https://www.football-data.co.uk/mmz4281/{season}/{div_code}.csv"
            try:
                resp = session.get(url, timeout=timeout)
                if resp.status_code == 200 and len(resp.text) > 200:
                    resp.encoding = resp.apparent_encoding or "utf-8"
                    inserted = _ingest_csv_text(
                        conn,
                        resp.text,
                        country,
                        league,
                        div_code,
                        f"football-data:{season}/{div_code}",
                    )
                    added += inserted
                    files_ok += 1
                else:
                    files_failed += 1
            except Exception:
                files_failed += 1

    if include_global_new:
        for div_code, (country, league) in GLOBAL_NEW_LEAGUES.items():
            url = f"https://www.football-data.co.uk/new/{div_code}.csv"
            try:
                resp = session.get(url, timeout=timeout)
                if resp.status_code == 200 and len(resp.text) > 200:
                    resp.encoding = resp.apparent_encoding or "utf-8"
                    inserted = _ingest_csv_text(
                        conn,
                        resp.text,
                        country,
                        league,
                        div_code,
                        f"football-data:new/{div_code}",
                    )
                    added += inserted
                    files_ok += 1
                else:
                    files_failed += 1
            except Exception:
                files_failed += 1

    total_matches = conn.execute("SELECT COUNT(*) FROM matches").fetchone()[0]
    leagues_count = conn.execute("SELECT COUNT(DISTINCT division_code) FROM matches").fetchone()[0]
    conn.close()
    return {
        "added": added,
        "files_ok": files_ok,
        "files_failed": files_failed,
        "total_matches": total_matches,
        "leagues_count": leagues_count,
    }


def load_matches_chronological(db_path: Path = DB_PATH) -> List[Dict[str, Any]]:
    conn = init_db(db_path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """
        SELECT * FROM matches
        ORDER BY match_date ASC, id ASC
        """
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]
