from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any


@dataclass
class IngestedRecord:
    external_id: str | None
    title: str
    url: str
    published_at: datetime | None
    author: str | None
    summary: str | None
    payload: dict[str, Any] | None = None


@dataclass
class ConnectorResult:
    records: list[IngestedRecord] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    source_config_updates: dict[str, Any] = field(default_factory=dict)
