from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import feedparser
import requests

from app.core.config import get_settings
from app.services.connectors.base import ConnectorResult, IngestedRecord

settings = get_settings()



def _parse_feed_datetime(entry: Any) -> datetime | None:
    struct_time = getattr(entry, "published_parsed", None) or getattr(entry, "updated_parsed", None)
    if not struct_time:
        return None
    return datetime(*struct_time[:6], tzinfo=timezone.utc)



def _build_request_params(source_config: dict[str, Any], auth_config: dict[str, Any] | None) -> dict[str, Any]:
    headers: dict[str, str] = {"User-Agent": settings.user_agent}
    headers.update(source_config.get("headers", {}))
    if auth_config:
        headers.update(auth_config.get("headers", {}))
        bearer_token = auth_config.get("bearer_token")
        if bearer_token and "Authorization" not in headers:
            headers["Authorization"] = f"Bearer {bearer_token}"

    params: dict[str, Any] = {
        "headers": headers,
        "timeout": settings.request_timeout_seconds,
    }

    username = (auth_config or {}).get("username")
    password = (auth_config or {}).get("password")
    if username and password:
        params["auth"] = (username, password)

    return params


def fetch_rss(
    source_config: dict[str, Any],
    *,
    source_name: str,
    auth_config: dict[str, Any] | None = None,
) -> ConnectorResult:
    result = ConnectorResult()
    feed_url = source_config.get("url")
    if not feed_url:
        result.errors.append("Missing RSS url in source config")
        return result

    try:
        response = requests.get(feed_url, **_build_request_params(source_config, auth_config))
        response.raise_for_status()
        parsed = feedparser.parse(response.content)
    except Exception as exc:
        result.errors.append(f"RSS fetch error for {source_name}: {exc}")
        return result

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
