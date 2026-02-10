from datetime import datetime, timedelta, timezone

from app.core.enums import SourceType
from app.db.models import Source
from app.services.pipeline import PipelineService
from app.services.retry import RetryPolicy



def _source(last_fetched_at, polling_minutes=60):
    return Source(
        source_type=SourceType.RSS,
        name="test-source",
        enabled=True,
        polling_minutes=polling_minutes,
        tags_json=["EV"],
        config_json={"url": "https://example.com/feed"},
        auth_json=None,
        last_fetched_at=last_fetched_at,
    )



def test_source_due_when_never_fetched():
    due, next_due = PipelineService._source_is_due(_source(None), datetime.now(timezone.utc))
    assert due is True
    assert next_due is None



def test_source_not_due_within_polling_window():
    now = datetime.now(timezone.utc)
    last_fetched = now - timedelta(minutes=20)
    due, next_due = PipelineService._source_is_due(_source(last_fetched, polling_minutes=60), now)

    assert due is False
    assert next_due is not None
    assert next_due > now



def test_retry_policy_delay_is_capped():
    policy = RetryPolicy(max_retries=5, initial_delay_seconds=1.0, backoff_multiplier=2.0, max_delay_seconds=3.0)
    assert policy.delay_for_attempt(1) == 1.0
    assert policy.delay_for_attempt(2) == 2.0
    assert policy.delay_for_attempt(3) == 3.0
    assert policy.delay_for_attempt(4) == 3.0
