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



def _get_html(url: str, *, js_render: bool) -> str | None:
    if not _can_fetch(url):
        return None

    headers = {"User-Agent": settings.user_agent}
    if js_render:
        try:
            from playwright.sync_api import sync_playwright

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(user_agent=settings.user_agent)
                page.goto(url, wait_until="networkidle", timeout=settings.request_timeout_seconds * 1000)
                html = page.content()
                browser.close()
                return html
        except Exception:
            return None

    try:
        response = requests.get(url, headers=headers, timeout=settings.request_timeout_seconds)
        response.raise_for_status()
        return response.text
    except Exception:
        return None



def _matches_allowlist(url: str, patterns: list[str]) -> bool:
    if not patterns:
        return True
    return any(re.search(pattern, url, flags=re.IGNORECASE) for pattern in patterns)



def fetch_scrape(source_config: dict[str, Any], *, source_name: str) -> ConnectorResult:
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
    title_selector = source_config.get("article_title_selector")
    per_page_limit = int(source_config.get("max_links_per_page", settings.max_scrape_links_per_page))

    for list_url in list_urls[: settings.max_scrape_list_pages]:
        html = _get_html(list_url, js_render=js_render)
        if not html:
            result.warnings.append(f"Could not fetch list page: {list_url}")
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
                result.warnings.append(f"robots.txt disallowed: {article_url}")
                continue

            title = (node.get_text(" ", strip=True) or "").strip()
            if not title and title_selector:
                parent = node.parent if node else None
                if parent:
                    title_node = parent.select_one(title_selector)
                    if title_node:
                        title = title_node.get_text(" ", strip=True)

            if not title:
                title = article_url

            result.records.append(
                IngestedRecord(
                    external_id=article_url,
                    title=title,
                    url=article_url,
                    published_at=datetime.now(timezone.utc),
                    author=None,
                    summary=None,
                    payload={"list_url": list_url, "selector": selector},
                )
            )

            time.sleep(settings.request_rate_limit_seconds)

    return result
