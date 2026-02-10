from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from math import log1p

from app.core.enums import Topic
from app.db.models import Article

ENTITY_PRIORITY_ORDER: tuple[tuple[str, str], ...] = (
    ("tesla", r"\btesla\b"),
    ("hypercars", r"\bhypercars?\b"),
    ("nvidia", r"\bnvidia\b"),
    ("openpilot", r"\bopen\s?pilot\b"),
    ("byd", r"\bbyd\b"),
)

ENTITY_PRIORITY_WEIGHTS = {
    "tesla": 30.0,
    "hypercars": 27.0,
    "nvidia": 24.0,
    "openpilot": 21.0,
    "byd": 18.0,
}

TOPIC_PRIORITY_WEIGHTS = {
    Topic.AV: 15.0,
    Topic.VEHICLE_SOFTWARE: 13.0,
    Topic.BMS: 11.0,
    Topic.BATTERY: 9.0,
    Topic.SDV: 7.0,
    Topic.EV: 5.0,
    Topic.OTHER: 3.0,
}


def _article_text(article: Article) -> str:
    parts = [
        article.title or "",
        article.summary or "",
        article.full_text or "",
    ]
    facts = article.extracted_facts_json or {}
    entities = article.entities_json or {}

    if isinstance(facts.get("who"), list):
        parts.extend(str(item) for item in facts["who"])
    if isinstance(entities.get("companies"), list):
        parts.extend(str(item) for item in entities["companies"])

    return " ".join(parts).lower()


def _priority_score(article: Article) -> float:
    haystack = _article_text(article)
    for key, pattern in ENTITY_PRIORITY_ORDER:
        if re.search(pattern, haystack, flags=re.IGNORECASE):
            return ENTITY_PRIORITY_WEIGHTS[key]
    return TOPIC_PRIORITY_WEIGHTS.get(article.topic, TOPIC_PRIORITY_WEIGHTS[Topic.OTHER])



def _facts_richness(article: Article) -> float:
    facts = article.extracted_facts_json or {}
    numbers = facts.get("numbers", [])
    who = facts.get("who", [])
    return min(1.0, (len(numbers) * 0.1) + (len(who) * 0.08))



def _recency_score(published_at: datetime | None, now: datetime) -> float:
    if not published_at:
        return 0.2

    if published_at.tzinfo is None:
        published_at = published_at.replace(tzinfo=timezone.utc)

    age_hours = max(0.0, (now - published_at).total_seconds() / 3600)
    return 1.0 / (1.0 + (age_hours / 12.0))



def score_article(article: Article, *, cluster_size: int, now: datetime | None = None) -> float:
    now = now or datetime.now(timezone.utc)

    priority_score = _priority_score(article)
    recency = _recency_score(article.published_at, now)
    facts = _facts_richness(article)
    impact = min(1.0, log1p(max(1, cluster_size)) / 1.2)

    score = priority_score + (recency * 0.5) + (facts * 0.3) + (impact * 0.2)
    if article.status.value == "ignored":
        score -= 1.0
    return round(score, 6)



def select_top_articles(
    articles: list[Article],
    *,
    cluster_sizes: dict[int, int],
    now: datetime | None = None,
    min_items: int = 3,
    max_items: int = 7,
    desired_items: int = 5,
) -> list[Article]:
    now = now or datetime.now(timezone.utc)
    horizon = now - timedelta(hours=24)

    eligible: list[Article] = []
    supported_topics = set(TOPIC_PRIORITY_WEIGHTS.keys())
    for article in articles:
        if article.status.value not in {"new", "selected"}:
            continue
        if article.topic not in supported_topics:
            continue
        if article.published_at and article.published_at.tzinfo is None:
            article.published_at = article.published_at.replace(tzinfo=timezone.utc)
        if article.published_at and article.published_at < horizon:
            continue
        article.relevance_score = score_article(article, cluster_size=cluster_sizes.get(article.id, 1), now=now)
        eligible.append(article)

    eligible.sort(key=lambda x: x.relevance_score or 0.0, reverse=True)

    cap = max(min_items, min(desired_items, max_items))
    return eligible[:cap]
