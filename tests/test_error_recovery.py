from __future__ import annotations

import pytest

from app.services.pipeline import PipelineService, StepRecoveryExhaustedError
from app.services.retry import RetryPolicy


class _DummySession:
    def __init__(self):
        self.rollback_calls = 0
        self.commit_calls = 0

    def rollback(self):
        self.rollback_calls += 1

    def commit(self):
        self.commit_calls += 1


def test_run_step_with_recovery_recovers_after_retry(monkeypatch):
    service = object.__new__(PipelineService)
    session = _DummySession()
    events: list[dict] = []

    service._pipeline_step_retry_policy = lambda: RetryPolicy(
        max_retries=3,
        initial_delay_seconds=0.1,
        backoff_multiplier=1.0,
        max_delay_seconds=0.1,
    )
    service._log_step = lambda *args, **kwargs: events.append(kwargs)
    monkeypatch.setattr("app.services.pipeline.time.sleep", lambda _seconds: None)

    calls = {"count": 0}

    def flaky_step():
        calls["count"] += 1
        if calls["count"] == 1:
            raise RuntimeError("temporary failure")
        return "ok"

    result, attempts = service._run_step_with_recovery(
        session=session,
        run_id="run-1",
        step="dedup",
        fn=flaky_step,
    )

    assert result == "ok"
    assert attempts == 2
    assert session.rollback_calls == 1
    assert any(event.get("message", "").startswith("Step recovered after retry") for event in events)


def test_run_step_with_recovery_raises_when_exhausted(monkeypatch):
    service = object.__new__(PipelineService)
    session = _DummySession()
    events: list[dict] = []

    service._pipeline_step_retry_policy = lambda: RetryPolicy(
        max_retries=2,
        initial_delay_seconds=0.1,
        backoff_multiplier=1.0,
        max_delay_seconds=0.1,
    )
    service._log_step = lambda *args, **kwargs: events.append(kwargs)
    monkeypatch.setattr("app.services.pipeline.time.sleep", lambda _seconds: None)

    def failing_step():
        raise ValueError("still failing")

    with pytest.raises(StepRecoveryExhaustedError) as exc_info:
        service._run_step_with_recovery(
            session=session,
            run_id="run-2",
            step="post_generation",
            fn=failing_step,
        )

    exc = exc_info.value
    assert exc.step == "post_generation"
    assert exc.attempts == 2
    assert session.rollback_calls == 2
    assert any(event.get("level") == "error" for event in events)
