from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import feedparser

from app.services.connectors.base import ConnectorResult, IngestedRecord



def _parse_feed_datetime(entry: Any) -> datetime | None:
    struct_time = getattr(entry, "published_parsed", None) or getattr(entry, "updated_parsed", None)
    if not struct_time:
        return None
    return datetime(*struct_time[:6], tzinfo=timezone.utc)



def fetch_rss(source_config: dict[str, Any], *, source_name: str) -> ConnectorResult:
    result = ConnectorResult()
    feed_url = source_config.get("url")
    if not feed_url:
        result.errors.append("Missing RSS url in source config")
        return result

    parsed = feedparser.parse(feed_url)
    if parsed.bozo:
        result.warnings.append(f"Feed parse warning for {source_name}: {parsed.bozo_exception}")

    max_items = int(source_config.get("max_items", 40))
    for entry in parsed.entries[: max(1, max_items)]:
        title = (getattr(entry, "title", "") or "").strip()
        link = (getattr(entry, "link", "") or "").strip()
        if not title or not link:
            continue

        summary = getattr(entry, "summary", None)
        author = getattr(entry, "author", None)
        external_id = getattr(entry, "id", None) or link

        result.records.append(
            IngestedRecord(
                external_id=external_id,
                title=title,
                url=link,
                published_at=_parse_feed_datetime(entry),
                author=author,
                summary=summary,
                payload={
                    "title": title,
                    "link": link,
                },
            )
        )

    return result
