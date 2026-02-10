from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import requests
import trafilatura

from app.core.config import get_settings
from app.core.enums import Topic
from app.services.url_utils import canonical_domain

settings = get_settings()

NUMBER_PATTERN = re.compile(
    r"\b(\d+(?:\.\d+)?)\s*(kwh|gwh|mwh|km|miles|usd|\$|eur|cny|tl|units|vehicles|percent|%)\b",
    re.IGNORECASE,
)
MONEY_PATTERN = re.compile(
    r"\b(?:\$|USD\s?|TL\s?)(\d+(?:\.\d+)?(?:\s?(?:million|billion|m|bn|milyon|milyar))?)\b",
    re.IGNORECASE,
)
COMPANY_HINTS = [
    "Tesla",
    "BYD",
    "CATL",
    "Ford",
    "GM",
    "Volkswagen",
    "Hyundai",
    "Rivian",
    "NIO",
    "XPeng",
    "Mercedes",
    "BMW",
    "Toyota",
    "Stellantis",
    "Panasonic",
    "Samsung SDI",
    "LG Energy Solution",
    "ChargePoint",
    "ABB",
    "Togg",
    "Ford Otosan",
    "Karsan",
    "Anadolu Isuzu",
]

AV_KEYWORDS = {
    "autonomous vehicle",
    "autonomous vehicles",
    "autonomous driving",
    "self-driving",
    "self driving",
    "robotaxi",
    "driverless",
    "otonom surus",
    "otonom sürüş",
    "otonom arac",
    "otonom araç",
}
VEHICLE_SOFTWARE_KEYWORDS = {
    "vehicle software",
    "software platform",
    "vehicle os",
    "automotive software",
    "automotive os",
    "ota",
    "middleware",
    "infotainment software",
    "telematics software",
    "ecu software",
}
BMS_KEYWORDS = {
    "bms",
    "battery management system",
    "battery management",
    "batarya yonetim sistemi",
    "batarya yönetim sistemi",
    "batarya yonetimi",
    "batarya yönetimi",
}
BATTERY_KEYWORDS = {
    "battery",
    "cell",
    "cathode",
    "anode",
    "lfp",
    "nmc",
    "solid-state",
    "recycling",
    "gwh",
    "kwh",
    "batarya",
    "pil",
    "katot",
    "anot",
    "kati hal",
    "katı hal",
}
SDV_KEYWORDS = {
    "software-defined vehicle",
    "software defined vehicle",
    "software-defined",
    "sdv",
    "yazilim tanimli arac",
    "yazılım tanımlı araç",
}
EV_KEYWORDS = {
    "electric vehicle",
    "ev",
    "charging",
    "range",
    "fast charging",
    "dcfc",
    "gigafactory",
    "elektrikli arac",
    "elektrikli araç",
    "sarj",
    "şarj",
    "menzil",
}


def _contains_keyword(text: str, keyword: str) -> bool:
    if " " in keyword or "-" in keyword:
        return keyword in text
    return re.search(rf"\b{re.escape(keyword)}\b", text) is not None


@dataclass
class ExtractedContent:
    text: str | None
    language: str | None



def fetch_html(url: str) -> str | None:
    try:
        response = requests.get(
            url,
            headers={"User-Agent": settings.user_agent},
            timeout=settings.request_timeout_seconds,
        )
        response.raise_for_status()
        return response.text
    except Exception:
        return None



def extract_full_text_from_html(html: str | None, *, url: str | None = None) -> ExtractedContent:
    if not html:
        return ExtractedContent(text=None, language=None)

    extracted = trafilatura.extract(
        html,
        url=url,
        include_comments=False,
        include_tables=False,
        no_fallback=False,
        output_format="json",
    )
    if not extracted:
        return ExtractedContent(text=None, language=None)

    try:
        payload = json.loads(extracted)
        text = payload.get("text")
        lang = payload.get("language")
        return ExtractedContent(text=text, language=lang)
    except Exception:
        text = trafilatura.extract(html, url=url, include_comments=False, include_tables=False)
        return ExtractedContent(text=text, language=None)



def extract_full_text_from_url(url: str) -> ExtractedContent:
    html = fetch_html(url)
    return extract_full_text_from_html(html, url=url)



def extract_companies(text: str) -> list[str]:
    found = {name for name in COMPANY_HINTS if re.search(rf"\b{re.escape(name)}\b", text, flags=re.IGNORECASE)}
    return sorted(found)



def extract_numbers(text: str) -> list[dict[str, str]]:
    numbers: list[dict[str, str]] = []
    for value, unit in NUMBER_PATTERN.findall(text):
        numbers.append({"value": value, "unit": unit})
    for money in MONEY_PATTERN.findall(text):
        numbers.append({"value": money, "unit": "money"})
    return numbers



def classify_topic(title: str, summary: str | None, full_text: str | None) -> Topic:
    haystack = " ".join(filter(None, [title, summary or "", full_text or ""]))
    low = haystack.lower()

    if any(_contains_keyword(low, keyword) for keyword in AV_KEYWORDS):
        return Topic.AV
    if any(_contains_keyword(low, keyword) for keyword in VEHICLE_SOFTWARE_KEYWORDS):
        return Topic.VEHICLE_SOFTWARE
    if any(_contains_keyword(low, keyword) for keyword in BMS_KEYWORDS):
        return Topic.BMS
    if any(_contains_keyword(low, keyword) for keyword in BATTERY_KEYWORDS):
        return Topic.BATTERY
    if any(_contains_keyword(low, keyword) for keyword in SDV_KEYWORDS):
        return Topic.SDV
    if any(_contains_keyword(low, keyword) for keyword in EV_KEYWORDS):
        return Topic.EV
    return Topic.OTHER



def extract_key_facts(*, title: str, summary: str | None, full_text: str | None, url: str) -> dict[str, Any]:
    content = " ".join(filter(None, [title, summary, full_text]))
    numbers = extract_numbers(content)
    companies = extract_companies(content)

    sentence_candidates = [s.strip() for s in re.split(r"(?<=[.!?])\s+", content) if len(s.strip()) > 40]
    what = sentence_candidates[0] if sentence_candidates else title
    when = None
    for pattern in [r"\b\d{4}-\d{2}-\d{2}\b", r"\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s+\d{4}\b"]:
        m = re.search(pattern, content, flags=re.IGNORECASE)
        if m:
            when = m.group(0)
            break

    where = canonical_domain(url)

    return {
        "who": companies[:8],
        "what": what[:320],
        "when": when,
        "where": where,
        "numbers": numbers[:20],
        "captured_at": datetime.utcnow().isoformat() + "Z",
    }
