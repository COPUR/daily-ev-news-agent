from __future__ import annotations

import time

from sqlalchemy import text

from app.core.config import get_settings
from app.core.logging import get_logger
from app.db.base import Base
from app.db.session import engine

settings = get_settings()
logger = get_logger(__name__)


def init_db() -> None:
    max_retries = max(1, settings.db_init_max_retries)
    delay = max(0.1, settings.db_init_retry_delay_seconds)

    last_error: Exception | None = None
    for attempt in range(1, max_retries + 1):
        try:
            with engine.connect() as connection:
                connection.execute(text("SELECT 1"))
            Base.metadata.create_all(bind=engine)
            return
        except Exception as exc:
            last_error = exc
            if attempt >= max_retries:
                break
            logger.warning(
                "db_init_retry",
                attempt=attempt,
                max_retries=max_retries,
                retry_delay_seconds=delay,
                error=str(exc),
            )
            time.sleep(delay)

    assert last_error is not None
    raise last_error
