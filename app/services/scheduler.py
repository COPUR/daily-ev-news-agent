from __future__ import annotations

from apscheduler.schedulers.background import BackgroundScheduler

from app.core.config import get_settings
from app.core.enums import RunTrigger
from app.core.logging import get_logger
from app.services.pipeline import get_pipeline_service

logger = get_logger(__name__)

scheduler = BackgroundScheduler(timezone="UTC")



def scheduled_pipeline_job() -> None:
    service = get_pipeline_service()
    outcome = service.run(trigger=RunTrigger.SCHEDULED)
    logger.info("scheduled_pipeline_finished", run_id=outcome.run_id, status=outcome.status)



def start_scheduler() -> None:
    settings = get_settings()
    if scheduler.running:
        return

    scheduler.add_job(
        scheduled_pipeline_job,
        trigger="cron",
        hour=settings.daily_post_hour_utc,
        minute=settings.daily_post_minute_utc,
        id="daily_ev_news_pipeline",
        replace_existing=True,
    )
    scheduler.start()
    logger.info(
        "scheduler_started",
        hour_utc=settings.daily_post_hour_utc,
        minute_utc=settings.daily_post_minute_utc,
    )



def stop_scheduler() -> None:
    if scheduler.running:
        scheduler.shutdown(wait=False)
        logger.info("scheduler_stopped")
