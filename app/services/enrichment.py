from __future__ import annotations

from typing import Any

import requests
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.db.models import Article, RelatedLink
from app.services.extraction import (
    classify_topic,
    extract_full_text_from_url,
    extract_key_facts,
)

settings = get_settings()



def enrich_article(session: Session, article: Article) -> None:
    if not article.full_text:
        extracted = extract_full_text_from_url(article.url)
        article.full_text = extracted.text
        if extracted.language:
            article.language = extracted.language

    topic = classify_topic(article.title, article.summary, article.full_text)
    article.topic = topic

    facts = extract_key_facts(
        title=article.title,
        summary=article.summary,
        full_text=article.full_text,
        url=article.url,
    )
    article.extracted_facts_json = facts
    article.entities_json = {
        "companies": facts.get("who", []),
    }

    if settings.serper_api_key:
        upsert_related_links(session, article)



def upsert_related_links(session: Session, article: Article) -> None:
    query = article.title
    if not query:
        return

    try:
        response = requests.post(
            settings.serper_endpoint,
            json={"q": query, "num": 5},
            headers={
                "X-API-KEY": settings.serper_api_key,
                "Content-Type": "application/json",
                "User-Agent": settings.user_agent,
            },
            timeout=settings.request_timeout_seconds,
        )
        response.raise_for_status()
        payload: dict[str, Any] = response.json()
        organic = payload.get("organic", [])[:5]

        session.query(RelatedLink).filter(RelatedLink.article_id == article.id).delete()
        for row in organic:
            session.add(
                RelatedLink(
                    article_id=article.id,
                    url=row.get("link", ""),
                    title=row.get("title"),
                    snippet=row.get("snippet"),
                    source_engine="serper",
                )
            )
    except Exception:
        # Enrichment remains successful even if optional search fails.
        return
