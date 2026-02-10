from __future__ import annotations

from app.api.main import _aggregate_recovery_metrics


def test_aggregate_recovery_metrics_summarizes_events():
    summaries = [
        {
            "recovery": {
                "total_retry_attempts": 3,
                "recovered_steps": 2,
                "failed_steps": 0,
                "events": [
                    {"step": "ingestion", "attempts": 2, "status": "recovered"},
                    {"step": "dedup", "attempts": 3, "status": "recovered"},
                ],
            }
        },
        {
            "recovery": {
                "total_retry_attempts": 1,
                "recovered_steps": 0,
                "failed_steps": 1,
                "events": [
                    {"step": "post_generation", "attempts": 2, "status": "failed"},
                ],
            }
        },
        None,
    ]

    result = _aggregate_recovery_metrics(summaries=summaries, days=14)

    assert result.days == 14
    assert result.recovered_steps == 2
    assert result.failed_steps == 1
    assert result.total_retry_attempts == 4

    by_step = {row.step: row for row in result.by_step}
    assert by_step["dedup"].recovered_count == 1
    assert by_step["dedup"].retry_attempts == 2
    assert by_step["post_generation"].failed_count == 1
    assert by_step["post_generation"].retry_attempts == 1
