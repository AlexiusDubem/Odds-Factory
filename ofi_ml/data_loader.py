"""
OFI Data Loader — Historical Football Match Warehouse (SQLite).

Downloads public historical match CSVs from football-data.co.uk across European
& global club divisions (results, half-time scores, shots, corners, cards, and
separate opening/closing odds) and stores them chronologically in SQLite with
strict deduplication, standardized team names, explicit season tracking, and
zero imputation of missing values.

IMPORTANT:
- Opening odds (`open_odds_*`) and closing odds (`close_odds_*`) are stored in
  strictly separate columns.
- Closing odds are NEVER used as pre-match model features.
"""

from __future__ import annotations

import csv
import io
import re
import sqlite3
import time
import unicodedata
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "ofi_warehouse.db"

# Major & secondary European seasons (latest 5 seasons including 2026/27)
EUROPEAN_SEASONS = ["2627", "2526", "2425", "2324", "2223"]
EUROPEAN_DIVISIONS: Dict[str, Tuple[str, str]] = {
    "E0": ("England", "Premier League"),
    "E1": ("England", "Championship"),
    "E2": ("England", "League One"),
    "E3": ("England", "League Two"),
    "EC": ("England", "National League"),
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
    "SC1": ("Scotland", "Championship"),
    "SC2": ("Scotland", "League One"),
    "SC3": ("Scotland", "League Two"),
    "G1": ("Greece", "Super League"),
}

# Worldwide extra leagues (multi-season cumulative files on football-data.co.uk/new)
GLOBAL_NEW_LEAGUES: Dict[str, Tuple[str, str]] = {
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

# Canonical alias map for common football-data.co.uk abbreviations/variants
TEAM_ALIASES: Dict[str, str] = {
    "man united": "Manchester United",
    "man utd": "Manchester United",
    "manchester utd": "Manchester United",
    "man city": "Manchester City",
    "nott'm forest": "Nottingham Forest",
    "nottm forest": "Nottingham Forest",
    "sheffield utd": "Sheffield United",
    "sheff utd": "Sheffield United",
    "sheffield weds": "Sheffield Wednesday",
    "wolves": "Wolverhampton",
    "spurs": "Tottenham",
    "tottenham hotspur": "Tottenham",
    "west brom": "West Bromwich Albion",
    "ath madrid": "Atletico Madrid",
    "atletico de madrid": "Atletico Madrid",
    "ath bilbao": "Athletic Bilbao",
    "betis": "Real Betis",
    "sociedad": "Real Sociedad",
    "vallecano": "Rayo Vallecano",
    "espanol": "Espanyol",
    "ein frankfurt": "Eintracht Frankfurt",
    "m'gladbach": "Borussia Monchengladbach",
    "monchengladbach": "Borussia Monchengladbach",
    "fortuna dusseldorf": "Fortuna Dusseldorf",
    "fc koln": "Koln",
    "paris sg": "PSG",
    "paris saint germain": "PSG",
    "st etienne": "Saint-Etienne",
    "st. etienne": "Saint-Etienne",
    "inter milan": "Inter",
    "ac milan": "Milan",
    "verona": "Hellas Verona",
    "sp lisbon": "Sporting CP",
    "sporting lisbon": "Sporting CP",
    "sp braga": "Braga",
    "fc porto": "Porto",
    "az alkmaar": "AZ Alkmaar",
    "psv eindhoven": "PSV",
    "feyenoord rotterdam": "Feyenoord",
    "olympiakos": "Olympiacos",
    "paok salonika": "PAOK",
    "karagumruk": "Fatih Karagumruk",
}


def standardize_team_name(name: str) -> str:
    """Standardize team names across CSVs (accents, spacing, punctuation, known aliases)."""
    raw = str(name or "").strip()
    if not raw:
        return ""
    s = unicodedata.normalize("NFD", raw)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("`", "'")
    s = re.sub(r"\s+", " ", s).strip()
    key = s.lower()
    if key in TEAM_ALIASES:
        return TEAM_ALIASES[key]
    return s


def format_season_label(raw_season: Optional[str], match_date: Optional[str] = None) -> str:
    """Normalize season strings (e.g. '2627' -> '2026-27', '2025/2026' -> '2025-26')."""
    s = str(raw_season or "").strip()
    if re.fullmatch(r"\d{4}", s):
        # Could be calendar year '2026' OR football-data code '2627'
        a, b = int(s[:2]), int(s[2:])
        if b == (a + 1) % 100 and a >= 10:
            return f"20{s[:2]}-{s[2:]}"
        return s
    m = re.fullmatch(r"(\d{4})[/\-](\d{2,4})", s)
    if m:
        y1 = m.group(1)
        y2 = m.group(2)[-2:]
        return f"{y1}-{y2}"
    if match_date and len(match_date) >= 7:
        try:
            yr = int(match_date[:4])
            mo = int(match_date[5:7])
            return f"{yr}-{str((yr + 1) % 100).zfill(2)}" if mo >= 7 else f"{yr - 1}-{str(yr % 100).zfill(2)}"
        except ValueError:
            pass
    return s or "unknown"


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """Add new schema columns safely on existing SQLite databases."""
    existing = {row[1] for row in conn.execute("PRAGMA table_info(matches)").fetchall()}
    additions = [
        ("season", "TEXT"),
        ("open_odds_h", "REAL"),
        ("open_odds_d", "REAL"),
        ("open_odds_a", "REAL"),
        ("open_odds_o25", "REAL"),
        ("open_odds_u25", "REAL"),
        ("close_odds_h", "REAL"),
        ("close_odds_d", "REAL"),
        ("close_odds_a", "REAL"),
        ("close_odds_o25", "REAL"),
        ("close_odds_u25", "REAL"),
    ]
    for col, col_type in additions:
        if col not in existing:
            conn.execute(f"ALTER TABLE matches ADD COLUMN {col} {col_type}")


def init_db(db_path: Path = DB_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS matches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            match_date TEXT NOT NULL,
            season TEXT,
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
            open_odds_h REAL,
            open_odds_d REAL,
            open_odds_a REAL,
            open_odds_o25 REAL,
            open_odds_u25 REAL,
            close_odds_h REAL,
            close_odds_d REAL,
            close_odds_a REAL,
            close_odds_o25 REAL,
            close_odds_u25 REAL,
            source TEXT NOT NULL,
            UNIQUE(match_date, division_code, home_team, away_team)
        )
        """
    )
    _ensure_columns(conn)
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
        s = str(val if val is not None else "").strip()
        if not s or s.lower() in ("na", "n/a", "nan", "null", "-"):
            return None
        return int(float(s))
    except (ValueError, TypeError):
        return None


def _to_non_neg_float(val: Any) -> Optional[float]:
    """Parse non-negative count/stat floats (preserves 0.0; never turns 0 into NULL)."""
    try:
        s = str(val if val is not None else "").strip()
        if not s or s.lower() in ("na", "n/a", "nan", "null", "-"):
            return None
        f = float(s)
        return f if f >= 0.0 else None
    except (ValueError, TypeError):
        return None


def _to_odds(val: Any) -> Optional[float]:
    """Parse valid decimal odds (> 1.01); returns None when missing or invalid."""
    try:
        s = str(val if val is not None else "").strip()
        if not s or s.lower() in ("na", "n/a", "nan", "null", "-"):
            return None
        f = float(s)
        return f if f > 1.01 else None
    except (ValueError, TypeError):
        return None


def _pick_odds(row: Dict[str, str], keys: List[str]) -> Optional[float]:
    for k in keys:
        v = _to_odds(row.get(k))
        if v is not None:
            return v
    return None


def _ingest_csv_text(
    conn: sqlite3.Connection,
    csv_text: str,
    country: str,
    league: str,
    div_code: str,
    source: str,
    default_season: Optional[str] = None,
) -> Dict[str, int]:
    reader = csv.DictReader(io.StringIO(csv_text))
    rows_to_upsert = []
    skipped_invalid = 0
    seen_in_file = set()
    dupes_in_file = 0

    for raw_row in reader:
        row = {str(k).lstrip("\ufeff").strip(): v for k, v in raw_row.items() if k}
        m_date = _parse_date(row.get("Date", ""))
        home = standardize_team_name(row.get("HomeTeam") or row.get("Home") or "")
        away = standardize_team_name(row.get("AwayTeam") or row.get("Away") or "")
        fthg = _to_int(row.get("FTHG") if row.get("FTHG") not in (None, "") else row.get("HG"))
        ftag = _to_int(row.get("FTAG") if row.get("FTAG") not in (None, "") else row.get("AG"))
        if not m_date or not home or not away or fthg is None or ftag is None:
            skipped_invalid += 1
            continue

        row_key = (m_date, div_code, home, away)
        if row_key in seen_in_file:
            dupes_in_file += 1
            continue
        seen_in_file.add(row_key)

        season = format_season_label(row.get("Season") or default_season, m_date)

        # Strictly separate OPENING vs CLOSING odds (never mix them!)
        open_h = _pick_odds(row, ["AvgH", "PSH", "B365H", "MaxH"])
        open_d = _pick_odds(row, ["AvgD", "PSD", "B365D", "MaxD"])
        open_a = _pick_odds(row, ["AvgA", "PSA", "B365A", "MaxA"])
        open_o25 = _pick_odds(row, ["Avg>2.5", "P>2.5", "B365>2.5", "Max>2.5"])
        open_u25 = _pick_odds(row, ["Avg<2.5", "P<2.5", "B365<2.5", "Max<2.5"])

        close_h = _pick_odds(row, ["AvgCH", "PSCH", "B365CH", "MaxCH"])
        close_d = _pick_odds(row, ["AvgCD", "PSCD", "B365CD", "MaxCD"])
        close_a = _pick_odds(row, ["AvgCA", "PSCA", "B365CA", "MaxCA"])
        close_o25 = _pick_odds(row, ["AvgC>2.5", "PC>2.5", "B365C>2.5", "MaxC>2.5"])
        close_u25 = _pick_odds(row, ["AvgC<2.5", "PC<2.5", "B365C<2.5", "MaxC<2.5"])

        rows_to_upsert.append(
            (
                m_date,
                season,
                country,
                league,
                div_code,
                home,
                away,
                fthg,
                ftag,
                _to_int(row.get("HTHG")),
                _to_int(row.get("HTAG")),
                _to_non_neg_float(row.get("HS")),
                _to_non_neg_float(row.get("AS")),
                _to_non_neg_float(row.get("HST")),
                _to_non_neg_float(row.get("AST")),
                _to_non_neg_float(row.get("HC")),
                _to_non_neg_float(row.get("AC")),
                _to_non_neg_float(row.get("HY")),
                _to_non_neg_float(row.get("AY")),
                _to_non_neg_float(row.get("HR")),
                _to_non_neg_float(row.get("AR")),
                open_h,
                open_d,
                open_a,
                open_o25,
                open_u25,
                open_h,
                open_d,
                open_a,
                open_o25,
                open_u25,
                close_h,
                close_d,
                close_a,
                close_o25,
                close_u25,
                source,
            )
        )

    if not rows_to_upsert:
        return {"upserted": 0, "skipped_invalid": skipped_invalid, "dupes_in_file": dupes_in_file}

    before = conn.total_changes
    conn.executemany(
        """
        INSERT INTO matches (
            match_date, season, country, league, division_code, home_team, away_team,
            fthg, ftag, hthg, htag, hs, as_, hst, ast, hc, ac, hy, ay, hr, ar,
            odds_h, odds_d, odds_a, odds_o25, odds_u25,
            open_odds_h, open_odds_d, open_odds_a, open_odds_o25, open_odds_u25,
            close_odds_h, close_odds_d, close_odds_a, close_odds_o25, close_odds_u25,
            source
        ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(match_date, division_code, home_team, away_team) DO UPDATE SET
            season = COALESCE(excluded.season, matches.season),
            hthg = COALESCE(excluded.hthg, matches.hthg),
            htag = COALESCE(excluded.htag, matches.htag),
            hs = COALESCE(excluded.hs, matches.hs),
            as_ = COALESCE(excluded.as_, matches.as_),
            hst = COALESCE(excluded.hst, matches.hst),
            ast = COALESCE(excluded.ast, matches.ast),
            hc = COALESCE(excluded.hc, matches.hc),
            ac = COALESCE(excluded.ac, matches.ac),
            hy = COALESCE(excluded.hy, matches.hy),
            ay = COALESCE(excluded.ay, matches.ay),
            hr = COALESCE(excluded.hr, matches.hr),
            ar = COALESCE(excluded.ar, matches.ar),
            odds_h = COALESCE(excluded.open_odds_h, matches.odds_h),
            odds_d = COALESCE(excluded.open_odds_d, matches.odds_d),
            odds_a = COALESCE(excluded.open_odds_a, matches.odds_a),
            odds_o25 = COALESCE(excluded.open_odds_o25, matches.odds_o25),
            odds_u25 = COALESCE(excluded.open_odds_u25, matches.odds_u25),
            open_odds_h = COALESCE(excluded.open_odds_h, matches.open_odds_h),
            open_odds_d = COALESCE(excluded.open_odds_d, matches.open_odds_d),
            open_odds_a = COALESCE(excluded.open_odds_a, matches.open_odds_a),
            open_odds_o25 = COALESCE(excluded.open_odds_o25, matches.open_odds_o25),
            open_odds_u25 = COALESCE(excluded.open_odds_u25, matches.open_odds_u25),
            close_odds_h = COALESCE(excluded.close_odds_h, matches.close_odds_h),
            close_odds_d = COALESCE(excluded.close_odds_d, matches.close_odds_d),
            close_odds_a = COALESCE(excluded.close_odds_a, matches.close_odds_a),
            close_odds_o25 = COALESCE(excluded.close_odds_o25, matches.close_odds_o25),
            close_odds_u25 = COALESCE(excluded.close_odds_u25, matches.close_odds_u25),
            source = excluded.source
        """,
        rows_to_upsert,
    )
    conn.commit()
    return {
        "upserted": conn.total_changes - before,
        "skipped_invalid": skipped_invalid,
        "dupes_in_file": dupes_in_file,
    }


def deduplicate_and_standardize_db(conn: sqlite3.Connection) -> Dict[str, int]:
    """
    Standardize existing team names & backfill missing season labels in `matches`,
    removing any duplicate rows that collapse onto the same natural key.
    """
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT id, match_date, season, division_code, home_team, away_team, source, odds_h, open_odds_h FROM matches ORDER BY id ASC"
    ).fetchall()

    seen: Dict[Tuple[str, str, str, str], int] = {}
    ids_to_delete: List[int] = []
    updates: List[Tuple[str, str, str, int]] = []

    for r in rows:
        nh = standardize_team_name(r["home_team"])
        na = standardize_team_name(r["away_team"])
        ns = r["season"]
        if not ns:
            src = str(r["source"] or "")
            m_src = re.search(r"football-data:(\d{4})/", src)
            ns = format_season_label(m_src.group(1) if m_src else None, r["match_date"])

        key = (r["match_date"], r["division_code"], nh, na)
        if key in seen:
            ids_to_delete.append(int(r["id"]))
            continue

        seen[key] = int(r["id"])
        needs_update = (nh != r["home_team"]) or (na != r["away_team"]) or (ns != r["season"])
        if needs_update:
            updates.append((nh, na, ns, int(r["id"])))

    # Delete duplicates BEFORE updating names so UNIQUE constraints never collide
    if ids_to_delete:
        conn.executemany("DELETE FROM matches WHERE id = ?", [(i,) for i in ids_to_delete])
    if updates:
        conn.executemany(
            "UPDATE matches SET home_team = ?, away_team = ?, season = ? WHERE id = ?",
            updates,
        )

    conn.commit()
    return {"standardized": len(updates), "removed_dupes": len(ids_to_delete)}


def _fetch_csv_with_retry(session: requests.Session, url: str, timeout: int = 15, retries: int = 3) -> Optional[str]:
    for attempt in range(retries):
        try:
            resp = session.get(url, timeout=timeout)
            if resp.status_code == 200 and len(resp.text) > 150:
                resp.encoding = "utf-8-sig"
                return resp.text
            if resp.status_code == 404:
                return None
        except Exception:
            pass
        if attempt + 1 < retries:
            time.sleep(0.6 * (attempt + 1))
    return None


def sync_historical_warehouse(
    seasons: List[str] = EUROPEAN_SEASONS,
    include_global_new: bool = True,
    timeout: int = 15,
    db_path: Path = DB_PATH,
) -> Dict[str, Any]:
    """Download & clean public historical match CSVs across European and global divisions."""
    conn = init_db(db_path)
    cleanup_stats = deduplicate_and_standardize_db(conn)

    upserted = 0
    files_ok = 0
    files_failed: List[str] = []
    dupes_in_files = 0

    session = requests.Session()
    session.headers.update(HEADERS)

    for season in seasons:
        for div_code, (country, league) in EUROPEAN_DIVISIONS.items():
            url = f"https://www.football-data.co.uk/mmz4281/{season}/{div_code}.csv"
            csv_text = _fetch_csv_with_retry(session, url, timeout=timeout, retries=3)
            if csv_text:
                res = _ingest_csv_text(
                    conn,
                    csv_text,
                    country,
                    league,
                    div_code,
                    f"football-data:{season}/{div_code}",
                    default_season=season,
                )
                upserted += res["upserted"]
                dupes_in_files += res["dupes_in_file"]
                files_ok += 1
            else:
                files_failed.append(f"{season}/{div_code}")

    if include_global_new:
        for div_code, (country, league) in GLOBAL_NEW_LEAGUES.items():
            url = f"https://www.football-data.co.uk/new/{div_code}.csv"
            csv_text = _fetch_csv_with_retry(session, url, timeout=timeout, retries=3)
            if csv_text:
                res = _ingest_csv_text(
                    conn,
                    csv_text,
                    country,
                    league,
                    div_code,
                    f"football-data:new/{div_code}",
                )
                upserted += res["upserted"]
                dupes_in_files += res["dupes_in_file"]
                files_ok += 1
            else:
                files_failed.append(f"new/{div_code}")

    total_matches = conn.execute("SELECT COUNT(*) FROM matches").fetchone()[0]
    leagues_count = conn.execute("SELECT COUNT(DISTINCT division_code) FROM matches").fetchone()[0]
    conn.close()
    return {
        "upserted": upserted,
        "files_ok": files_ok,
        "files_failed_count": len(files_failed),
        "files_failed": files_failed,
        "dupes_in_files": dupes_in_files,
        "cleanup": cleanup_stats,
        "total_matches": total_matches,
        "leagues_count": leagues_count,
    }


def get_warehouse_report(db_path: Path = DB_PATH) -> Dict[str, Any]:
    """Return match counts per league & season, feature coverage, and date bounds."""
    conn = init_db(db_path)
    total, min_date, max_date = conn.execute(
        "SELECT COUNT(*), MIN(match_date), MAX(match_date) FROM matches"
    ).fetchone()

    per_league = []
    for row in conn.execute(
        """
        SELECT
            division_code,
            country,
            league,
            COUNT(*) AS n,
            MIN(match_date) AS min_d,
            MAX(match_date) AS max_d,
            SUM(CASE WHEN hthg IS NOT NULL AND htag IS NOT NULL THEN 1 ELSE 0 END) AS ht_n,
            SUM(CASE WHEN hs IS NOT NULL AND as_ IS NOT NULL THEN 1 ELSE 0 END) AS shots_n,
            SUM(CASE WHEN hc IS NOT NULL AND ac IS NOT NULL THEN 1 ELSE 0 END) AS corners_n,
            SUM(CASE WHEN hy IS NOT NULL AND ay IS NOT NULL THEN 1 ELSE 0 END) AS cards_n,
            SUM(CASE WHEN open_odds_h IS NOT NULL THEN 1 ELSE 0 END) AS open_odds_n,
            SUM(CASE WHEN close_odds_h IS NOT NULL THEN 1 ELSE 0 END) AS close_odds_n
        FROM matches
        GROUP BY division_code
        ORDER BY division_code ASC
        """
    ).fetchall():
        n = row[3] or 1
        per_league.append(
            {
                "division_code": row[0],
                "country": row[1],
                "league": row[2],
                "matches": row[3],
                "min_date": row[4],
                "max_date": row[5],
                "ht_pct": round(100.0 * row[6] / n, 1),
                "shots_pct": round(100.0 * row[7] / n, 1),
                "corners_pct": round(100.0 * row[8] / n, 1),
                "cards_pct": round(100.0 * row[9] / n, 1),
                "open_odds_pct": round(100.0 * row[10] / n, 1),
                "close_odds_pct": round(100.0 * row[11] / n, 1),
            }
        )

    per_season = [
        {"division_code": r[0], "season": r[1] or "unknown", "matches": r[2], "max_date": r[3]}
        for r in conn.execute(
            """
            SELECT division_code, season, COUNT(*), MAX(match_date)
            FROM matches
            GROUP BY division_code, season
            ORDER BY division_code ASC, season DESC
            """
        ).fetchall()
    ]

    conn.close()
    return {
        "total_matches": total,
        "min_date": min_date,
        "max_date": max_date,
        "leagues_count": len(per_league),
        "per_league": per_league,
        "per_season": per_season,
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
