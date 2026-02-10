from __future__ import annotations

import sys
from pathlib import Path

from sqlalchemy import select

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.core.enums import SourceType
from app.db.init_db import init_db
from app.db.models import Source
from app.db.session import SessionLocal

DEFAULT_SOURCES = [
    {
        "source_type": SourceType.RSS,
        "name": "Electrek RSS",
        "enabled": True,
        "polling_minutes": 180,
        "tags_json": ["EV", "Battery"],
        "config_json": {
            "url": "https://electrek.co/feed/",
            "max_items": 20,
        },
    },
    {
        "source_type": SourceType.SCRAPE,
        "name": "InsideEVs News",
        "enabled": True,
        "polling_minutes": 360,
        "tags_json": ["EV", "SDV", "Battery"],
        "config_json": {
            "base_url": "https://insideevs.com",
            "list_urls": ["https://insideevs.com/news/"],
            "article_link_selector": "a",
            "allowlist_patterns": ["/news/"],
            "js_render": False,
            "max_links_per_page": 20,
        },
    },
    {
        "source_type": SourceType.X,
        "name": "Tesla on X",
        "enabled": False,
        "polling_minutes": 120,
        "tags_json": ["EV", "SDV"],
        "config_json": {
            "handle": "Tesla",
            "fetch_limit": 20,
            "last_seen_id": None,
        },
    },
    {
        "source_type": SourceType.GROK,
        "name": "Grok EV Search",
        "enabled": False,
        "polling_minutes": 240,
        "tags_json": ["AV", "Vehicle Software", "BMS", "Battery", "SDV", "EV"],
        "config_json": {
            "query": "latest AV, vehicle software, BMS, battery, SDV, and EV industry news",
            "max_items": 8,
        },
    },
]



def main() -> None:
    init_db()

    with SessionLocal() as session:
        for source_data in DEFAULT_SOURCES:
            exists = session.scalar(select(Source).where(Source.name == source_data["name"]))
            if exists:
                continue
            session.add(Source(**source_data))
        session.commit()

    print("Seed complete.")


if __name__ == "__main__":
    main()
