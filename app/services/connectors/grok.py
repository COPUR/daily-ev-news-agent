from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

import requests
from dateutil import parser as date_parser

from app.core.config import get_settings
from app.services.connectors.base import ConnectorResult, IngestedRecord

settings = get_settings()



def _extract_text_from_response(payload: dict[str, Any]) -> str:
    if isinstance(payload.get("output_text"), str) and payload["output_text"].strip():
        return payload["output_text"].strip()

    # OpenAI-compatible responses API structure
    output = payload.get("output", [])
    collected: list[str] = []
    if isinstance(output, list):
        for item in output:
            if not isinstance(item, dict):
                continue
            content = item.get("content")
            if isinstance(content, list):
                for chunk in content:
                    if not isinstance(chunk, dict):
                        continue
                    text = chunk.get("text")
                    if isinstance(text, str) and text.strip():
                        collected.append(text.strip())
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                collected.append(text.strip())

    # Chat completions style fallback
    choices = payload.get("choices")
    if isinstance(choices, list) and choices:
        first = choices[0]
        if isinstance(first, dict):
            message = first.get("message", {})
            if isinstance(message, dict):
                content = message.get("content")
                if isinstance(content, str) and content.strip():
                    collected.append(content.strip())
                elif isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict):
                            text = block.get("text")
                            if isinstance(text, str) and text.strip():
                                collected.append(text.strip())

    return "\n".join(collected).strip()



def _safe_parse_json(text: str) -> dict[str, Any] | list[Any] | None:
    if not text:
        return None

    try:
        return json.loads(text)
    except Exception:
        pass

    for start_ch, end_ch in (("{", "}"), ("[", "]")):
        start = text.find(start_ch)
        end = text.rfind(end_ch)
        if start >= 0 and end > start:
            fragment = text[start : end + 1]
            try:
                return json.loads(fragment)
            except Exception:
                continue
    return None



def _parse_datetime(value: str | None) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    try:
        dt = date_parser.parse(value, fuzzy=True)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None



def _extract_items(parsed: dict[str, Any] | list[Any] | None) -> list[dict[str, Any]]:
    if parsed is None:
        return []
    if isinstance(parsed, list):
        return [item for item in parsed if isinstance(item, dict)]
    if isinstance(parsed, dict):
        for key in ("items", "news", "results", "articles"):
            val = parsed.get(key)
            if isinstance(val, list):
                return [item for item in val if isinstance(item, dict)]
    return []



def fetch_grok(
    source_config: dict[str, Any],
    *,
    source_name: str,
    auth_config: dict[str, Any] | None = None,
) -> ConnectorResult:
    result = ConnectorResult()

    api_key = (auth_config or {}).get("api_key") or settings.xai_api_key
    if not api_key:
        result.warnings.append("Grok connector unconfigured: missing XAI_API_KEY")
        return result

    query = source_config.get("query") or "latest AV, vehicle software, BMS, battery, SDV, and EV news"
    max_items = max(1, int(source_config.get("max_items", 8)))
    model = source_config.get("model") or settings.xai_model

    prompt = (
        "Find the latest autonomous vehicles (AV), vehicle software, BMS, battery, SDV, and EV news using web search. "
        f"Focus query: {query}. "
        f"Return strictly valid JSON with up to {max_items} unique entries in this shape: "
        '{"items":[{"title":"...","url":"https://...","summary":"...","published_at":"ISO-8601 or null","source":"..."}]}. '
        "Only include items with a real URL."
    )

    endpoint = f"{settings.xai_base_url.rstrip('/')}/responses"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    request_payload = {
        "model": model,
        "input": prompt,
        "tools": [{"type": "web_search"}],
    }

    try:
        response = requests.post(
            endpoint,
            headers=headers,
            json=request_payload,
            timeout=settings.request_timeout_seconds,
        )
        response.raise_for_status()
    except Exception as exc:
        result.errors.append(f"Grok connector request failed ({source_name}): {exc}")
        return result

    payload = response.json()
    text = _extract_text_from_response(payload)
    parsed = _safe_parse_json(text)
    items = _extract_items(parsed)

    if not items:
        result.warnings.append(f"Grok connector returned no parseable items for source: {source_name}")
        return result

    seen_urls: set[str] = set()
    for item in items:
        title = str(item.get("title") or "").strip()
        url = str(item.get("url") or "").strip()
        if not title or not url:
            continue
        if url in seen_urls:
            continue
        seen_urls.add(url)

        published_at = _parse_datetime(item.get("published_at")) or datetime.now(timezone.utc)
        summary = str(item.get("summary") or "").strip() or None
        author = str(item.get("source") or "").strip() or "grok-web-search"

        result.records.append(
            IngestedRecord(
                external_id=url,
                title=title,
                url=url,
                published_at=published_at,
                author=author,
                summary=summary,
                payload={
                    "provider": "grok",
                    "model": model,
                    "query": query,
                    "raw_item": item,
                },
            )
        )

        if len(result.records) >= max_items:
            break

    if not result.records:
        result.warnings.append(f"Grok connector returned items but none were usable for source: {source_name}")

    return result
