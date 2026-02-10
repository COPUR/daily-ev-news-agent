from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any
from urllib.parse import urljoin, urlparse
from urllib.robotparser import RobotFileParser

import requests
from bs4 import BeautifulSoup
from dateutil import parser as date_parser

from app.core.config import get_settings
from app.services.connectors.base import ConnectorResult, IngestedRecord

settings = get_settings()


@lru_cache(maxsize=256)
def _robots_parser(root: str) -> RobotFileParser:
    parser = RobotFileParser()
    parser.set_url(urljoin(root, "/robots.txt"))
    try:
        parser.read()
    except Exception:
        pass
    return parser



def _can_fetch(url: str) -> bool:
    parsed = urlparse(url)
    root = f"{parsed.scheme}://{parsed.netloc}"
    parser = _robots_parser(root)
    try:
        return parser.can_fetch(settings.user_agent, url)
    except Exception:
        return True



def _build_headers(source_config: dict[str, Any], auth_config: dict[str, Any] | None) -> dict[str, str]:
    headers: dict[str, str] = {"User-Agent": settings.user_agent}
    headers.update(source_config.get("headers", {}))
    if auth_config:
        headers.update(auth_config.get("headers", {}))
        bearer_token = auth_config.get("bearer_token")
        if bearer_token and "Authorization" not in headers:
            headers["Authorization"] = f"Bearer {bearer_token}"
    return headers



def _build_request_kwargs(source_config: dict[str, Any], auth_config: dict[str, Any] | None) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "headers": _build_headers(source_config, auth_config),
        "timeout": settings.request_timeout_seconds,
    }
    username = (auth_config or {}).get("username")
    password = (auth_config or {}).get("password")
    if username and password:
        kwargs["auth"] = (username, password)
    cookies = (auth_config or {}).get("cookies")
    if cookies:
        kwargs["cookies"] = cookies
    return kwargs



def _get_html(url: str, *, js_render: bool, source_config: dict[str, Any], auth_config: dict[str, Any] | None) -> str | None:
    if not _can_fetch(url):
        return None

    request_kwargs = _build_request_kwargs(source_config, auth_config)
    if js_render:
        try:
            from playwright.sync_api import sync_playwright

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(user_agent=settings.user_agent)
                cookies = (auth_config or {}).get("playwright_cookies") or (auth_config or {}).get("cookies")
                if isinstance(cookies, list) and cookies:
                    page.context.add_cookies(cookies)
                page.goto(url, wait_until="networkidle", timeout=settings.request_timeout_seconds * 1000)
                html = page.content()
                browser.close()
                return html
        except Exception:
            return None

    try:
        response = requests.get(url, **request_kwargs)
        response.raise_for_status()
        return response.text
    except Exception:
        return None



def _matches_allowlist(url: str, patterns: list[str]) -> bool:
    if not patterns:
        return True
    return any(re.search(pattern, url, flags=re.IGNORECASE) for pattern in patterns)



def _parse_published_at(raw_value: str | None, datetime_format: str | None = None) -> datetime | None:
    if not raw_value:
        return None
    value = raw_value.strip()
    if not value:
        return None

    try:
        if datetime_format:
            dt = datetime.strptime(value, datetime_format)
        else:
            dt = date_parser.parse(value, fuzzy=True)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None



def _extract_text_or_attr(node, selector: str | None, attr: str | None = None) -> str | None:
    if not selector:
        return None
    parent = node.parent if node else None
    if not parent:
        return None
    found = parent.select_one(selector)
    if not found:
        return None
    if attr:
        value = found.get(attr)
        return value.strip() if isinstance(value, str) else None
    text = found.get_text(" ", strip=True)
    return text.strip() if text else None



def _extract_published_at(node, source_config: dict[str, Any]) -> datetime | None:
    selector = source_config.get("article_published_selector")
    attr = source_config.get("article_published_attr")
    regex = source_config.get("article_published_regex")
    datetime_format = source_config.get("article_published_datetime_format")

    raw_published = _extract_text_or_attr(node, selector, attr=attr)
    if raw_published and regex:
        match = re.search(regex, raw_published)
        raw_published = match.group(0) if match else raw_published

    return _parse_published_at(raw_published, datetime_format=datetime_format)



def _extract_author(node, source_config: dict[str, Any]) -> str | None:
    selector = source_config.get("article_author_selector")
    attr = source_config.get("article_author_attr")
    return _extract_text_or_attr(node, selector, attr=attr)



def _extract_title(node, source_config: dict[str, Any], fallback_url: str) -> str:
    title = (node.get_text(" ", strip=True) or "").strip()
    if title:
        return title

    title_selector = source_config.get("article_title_selector")
    extracted = _extract_text_or_attr(node, title_selector)
    if extracted:
        return extracted
    return fallback_url



def fetch_scrape(
    source_config: dict[str, Any],
    *,
    source_name: str,
    auth_config: dict[str, Any] | None = None,
) -> ConnectorResult:
    result = ConnectorResult()

    list_urls = source_config.get("list_urls") or []
    if not list_urls:
        result.errors.append("Missing list_urls for scrape source")
        return result

    selector = source_config.get("article_link_selector")
    if not selector:
        result.errors.append("Missing article_link_selector for scrape source")
        return result

    base_url = source_config.get("base_url")
    allowlist_patterns = source_config.get("allowlist_patterns", [])
    js_render = bool(source_config.get("js_render", False))
    url_attr = source_config.get("article_url_attr", "href")
    per_page_limit = int(source_config.get("max_links_per_page", settings.max_scrape_links_per_page))

    for list_url in list_urls[: settings.max_scrape_list_pages]:
        if not _can_fetch(list_url):
            result.warnings.append(f"robots_audit:list_disallowed:{list_url}")
            continue

        html = _get_html(list_url, js_render=js_render, source_config=source_config, auth_config=auth_config)
        if not html:
            result.errors.append(f"Could not fetch list page: {list_url}")
            continue

        soup = BeautifulSoup(html, "html.parser")
        links = soup.select(selector)

        for node in links[:per_page_limit]:
            href = (node.get(url_attr) or "").strip()
            if not href:
                continue
            article_url = urljoin(base_url or list_url, href)
            if not _matches_allowlist(article_url, allowlist_patterns):
                continue
            if not _can_fetch(article_url):
                result.warnings.append(f"robots_audit:article_disallowed:{article_url}")
                continue

            title = _extract_title(node, source_config, fallback_url=article_url)
            published_at = _extract_published_at(node, source_config) or datetime.now(timezone.utc)
            author = _extract_author(node, source_config)

            result.records.append(
                IngestedRecord(
                    external_id=article_url,
                    title=title,
                    url=article_url,
                    published_at=published_at,
                    author=author,
                    summary=None,
                    payload={
                        "source_name": source_name,
                        "list_url": list_url,
                        "selector": selector,
                        "author": author,
                        "published_at": published_at.isoformat() if published_at else None,
                        "robots_allowed": True,
                    },
                )
            )

            time.sleep(settings.request_rate_limit_seconds)

    return result
