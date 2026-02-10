from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable, TypeVar

T = TypeVar("T")


@dataclass
class RetryPolicy:
    max_retries: int = 3
    initial_delay_seconds: float = 1.0
    backoff_multiplier: float = 2.0
    max_delay_seconds: float = 10.0

    def delay_for_attempt(self, attempt: int) -> float:
        # attempt is 1-based
        base = self.initial_delay_seconds * (self.backoff_multiplier ** max(0, attempt - 1))
        return min(self.max_delay_seconds, base)


def retry_call(
    fn: Callable[[], T],
    *,
    policy: RetryPolicy,
    should_retry: Callable[[Exception], bool] | None = None,
) -> tuple[T, int]:
    should_retry = should_retry or (lambda _: True)

    last_exc: Exception | None = None
    attempts = max(1, policy.max_retries)
    for attempt in range(1, attempts + 1):
        try:
            return fn(), attempt
        except Exception as exc:
            last_exc = exc
            if attempt >= attempts or not should_retry(exc):
                break
            time.sleep(policy.delay_for_attempt(attempt))

    assert last_exc is not None
    raise last_exc

