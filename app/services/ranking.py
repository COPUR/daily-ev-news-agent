from __future__ import annotations

from datetime import datetime, timedelta, timezone
from math import log1p

from app.core.enums import Topic
from app.db.models import Article

TOPIC_WEIGHTS = {
    Topic.AV: 1.6,
    Topic.VEHICLE_SOFTWARE: 1.5,
    Topic.BMS: 1.4,
    Topic.BATTERY: 1.3,
    Topic.SDV: 1.2,
    Topic.EV: 1.1,
    Topic.OTHER: 0.7,
}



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

    topic_score = TOPIC_WEIGHTS.get(article.topic, 0.7)
    recency = _recency_score(article.published_at, now)
    facts = _facts_richness(article)
    impact = min(1.0, log1p(max(1, cluster_size)) / 1.2)

    score = (topic_score * 0.45) + (recency * 0.25) + (facts * 0.2) + (impact * 0.1)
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
    supported_topics = set(TOPIC_WEIGHTS.keys())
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
