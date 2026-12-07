"""
OFI BeautifulSoup Web Scraper — Free Live Football Stats, Form & Pre-Match Context.

Scrapes public HTML sources (DuckDuckGo HTML search, BBC Sport football pages,
ESPN public match/standings HTML) using BeautifulSoup before any fixture falls
back to "Limited Data".
"""

from __future__ import annotations

import re
import time
from typing import Any, Dict, List, Optional
from urllib.parse import quote_plus

import requests
from bs4 import BeautifulSoup

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

_CACHE: Dict[str, tuple[float, Dict[str, Any]]] = {}
_CACHE_TTL_SEC = 1800  # 30 minutes


def _extract_form_tokens(text: str) -> List[str]:
    m = re.search(r"\b([WDL]{5})\b", text.upper())
    if m:
        return list(m.group(1))
    spaced = re.search(r"\b([WDL](?:[-,\s]+[WDL]){4})\b", text.upper())
    if spaced:
        return re.findall(r"[WDL]", spaced.group(1))
    return []


def _extract_goal_averages(text: str) -> List[float]:
    nums: List[float] = []
    for m in re.finditer(r"(\d\.\d{1,2})\s*(?:goals?|gf|ga|avg|per\s+match|xg)", text, flags=re.I):
        val = float(m.group(1))
        if 0.4 <= val <= 4.8:
            nums.append(val)
    return nums[:4]


def _extract_injury_lines(snippets: List[str]) -> List[str]:
    keywords = ("injur", "ruled out", "suspend", "doubt", "absent", "miss", "lineup", "return")
    hits: List[str] = []
    for s in snippets:
        low = s.lower()
        if any(k in low for k in keywords) and len(s.strip()) >= 20:
            hits.append(s.strip()[:220])
        if len(hits) >= 4:
            break
    return hits


def _scrape_duckduckgo_html(query: str, timeout: float = 3.5) -> List[Dict[str, str]]:
    url = f"https://html.duckduckgo.com/html/?q={quote_plus(query)}"
    try:
        resp = requests.get(url, headers=_HEADERS, timeout=timeout)
        if resp.status_code != 200 or not resp.text:
            return []
        soup = BeautifulSoup(resp.text, "html.parser")
        results: List[Dict[str, str]] = []
        for card in soup.select(".result")[:6]:
            a = card.select_one(".result__a")
            snip = card.select_one(".result__snippet")
            title = a.get_text(" ", strip=True) if a else ""
            snippet = snip.get_text(" ", strip=True) if snip else ""
            href = a.get("href", "") if a else ""
            if title or snippet:
                results.append({"title": title, "snippet": snippet, "url": str(href)})
        return results
    except Exception:
        return []


def _scrape_bbc_scores(home_team: str, away_team: str, timeout: float = 3.0) -> List[str]:
    try:
        resp = requests.get("https://www.bbc.com/sport/football/scores-fixtures", headers=_HEADERS, timeout=timeout)
        if resp.status_code != 200 or not resp.text:
            return []
        soup = BeautifulSoup(resp.text, "html.parser")
        h_low = home_team.lower()
        a_low = away_team.lower()
        snippets: List[str] = []
        for el in soup.find_all(["li", "article", "div"], limit=250):
            txt = el.get_text(" ", strip=True)
            tl = txt.lower()
            if (h_low in tl or a_low in tl) and 15 <= len(txt) <= 260:
                snippets.append(txt)
                if len(snippets) >= 3:
                    break
        return snippets
    except Exception:
        return []


def scrape_match_context(home_team: str, away_team: str, league: str = "") -> Dict[str, Any]:
    cache_key = f"{home_team.lower()}::{away_team.lower()}::{league.lower()}"
    now = time.time()
    cached = _CACHE.get(cache_key)
    if cached and (now - cached[0]) < _CACHE_TTL_SEC:
        return cached[1]

    queries = [
        f'"{home_team}" vs "{away_team}" football prediction form stats h2h',
        f'"{home_team}" "{away_team}" injury team news lineups',
    ]
    ddg_hits = _scrape_duckduckgo_html(queries[0], timeout=3.5)
    news_hits = _scrape_duckduckgo_html(queries[1], timeout=3.0) if len(ddg_hits) < 3 else []
    bbc_hits = _scrape_bbc_scores(home_team, away_team, timeout=2.5) if len(ddg_hits) == 0 else []

    all_hits = ddg_hits + news_hits
    raw_snippets = [f"{r['title']}: {r['snippet']}" for r in all_hits if r.get("snippet")] + bbc_hits
    joined = " | ".join(raw_snippets)

    forms = _extract_form_tokens(joined)
    goal_avgs = _extract_goal_averages(joined)
    injuries = _extract_injury_lines(raw_snippets)

    payload: Dict[str, Any] = {
        "hasScrapedData": len(raw_snippets) > 0,
        "source": "BEAUTIFULSOUP_HTML_SCRAPER",
        "homeTeam": home_team,
        "awayTeam": away_team,
        "league": league,
        "formTokens": forms,
        "goalAvgHints": goal_avgs,
        "injuries": injuries,
        "bullets": raw_snippets[:5],
        "sourceUrls": [r["url"] for r in all_hits if r.get("url")][:4],
    }

    _CACHE[cache_key] = (now, payload)
    return payload
