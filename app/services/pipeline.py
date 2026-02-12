from __future__ import annotations

import time
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.enums import ArticleStatus, RunStatus, RunTrigger, SourceType, Topic
from app.core.logging import get_logger
from app.db.models import (
    Article,
    DailyPost,
    DailyPostItem,
    DedupCluster,
    PipelineLog,
    PipelineRun,
    RawItem,
    Source,
)
from app.db.session import SessionLocal
from app.services.connectors.base import ConnectorResult
from app.services.connectors.grok import fetch_grok
from app.services.connectors.rss import fetch_rss
from app.services.connectors.scrape import fetch_scrape
from app.services.connectors.twitter_x import fetch_x
from app.services.dedup import DedupCandidate, cluster_candidates
from app.services.embeddings import EmbeddingProvider, serialize_embedding
from app.services.enrichment import enrich_article
from app.services.post_generation import generate_daily_post
from app.services.ranking import select_top_articles
from app.services.retry import RetryPolicy
from app.services.newsletter_documents import get_newsletter_store
from app.services.url_utils import canonical_domain, normalize_url
from app.core.config import get_settings

settings = get_settings()
logger = get_logger(__name__)


@dataclass
class PipelineOutcome:
    run_id: str
    status: str
    items_ingested: int
    items_normalized: int
    duplicates_count: int
    selected_count: int
    errors_count: int
    generated_post_id: int | None


class StepRecoveryExhaustedError(RuntimeError):
    def __init__(self, *, step: str, attempts: int, last_error: Exception):
        self.step = step
        self.attempts = attempts
        self.last_error = last_error
        super().__init__(f"Step '{step}' failed after {attempts} attempt(s): {last_error}")


class PipelineService:
    def __init__(self) -> None:
        self._embedder: EmbeddingProvider | None = None

    def _get_embedder(self) -> EmbeddingProvider:
        if self._embedder is None:
            self._embedder = EmbeddingProvider(
                backend=settings.embedding_backend,
                model_name=settings.embedding_model_name,
                local_files_only=settings.embedding_local_files_only,
            )
        return self._embedder

    def run(
        self,
        *,
        trigger: RunTrigger = RunTrigger.MANUAL,
        force_post: bool = False,
        output_language: str | None = None,
        run_id: str | None = None,
    ) -> PipelineOutcome:
        run_id = run_id or str(uuid.uuid4())
        session = SessionLocal()
        started_at = datetime.now(timezone.utc)

        run = PipelineRun(
            id=run_id,
            trigger=trigger,
            status=RunStatus.RUNNING,
            started_at=started_at,
        )
        session.add(run)
        session.commit()

        generated_post_id: int | None = None
        ingest_result: dict[str, Any] = {"items_ingested": 0, "errors_count": 0, "sources": []}
        normalized_count = 0
        dedup_count = 0
        selected: list[Article] = []
        run_error: str | None = None
        recovery_events: list[dict[str, Any]] = []
        recovery_retry_attempts = 0

        try:
            ingest_started = time.perf_counter()
            ingest_result, ingest_attempts = self._run_step_with_recovery(
                session=session,
                run_id=run_id,
                step="ingestion",
                fn=lambda: self._ingest_sources(session=session, run_id=run_id),
            )
            if ingest_attempts > 1:
                recovery_retry_attempts += ingest_attempts - 1
                recovery_events.append({"step": "ingestion", "attempts": ingest_attempts, "status": "recovered"})
            self._log_step(
                session,
                run_id,
                level="info",
                step="ingestion",
                message="Ingestion completed",
                payload={
                    "counts": ingest_result,
                    "attempts": ingest_attempts,
                    "recovered": ingest_attempts > 1,
                },
                duration_ms=self._elapsed_ms(ingest_started),
            )

            norm_started = time.perf_counter()
            normalized_count, norm_attempts = self._run_step_with_recovery(
                session=session,
                run_id=run_id,
                step="normalization",
                fn=lambda: self._normalize_raw_items(session=session, run_id=run_id),
            )
            if norm_attempts > 1:
                recovery_retry_attempts += norm_attempts - 1
                recovery_events.append({"step": "normalization", "attempts": norm_attempts, "status": "recovered"})
            self._log_step(
                session,
                run_id,
                level="info",
                step="normalization",
                message="Normalization completed",
                payload={
                    "normalized_count": normalized_count,
                    "attempts": norm_attempts,
                    "recovered": norm_attempts > 1,
                },
                duration_ms=self._elapsed_ms(norm_started),
            )

            enrich_started = time.perf_counter()
            _, enrich_attempts = self._run_step_with_recovery(
                session=session,
                run_id=run_id,
                step="enrichment",
                fn=lambda: self._enrich_articles(session=session, run_id=run_id),
            )
            if enrich_attempts > 1:
                recovery_retry_attempts += enrich_attempts - 1
                recovery_events.append({"step": "enrichment", "attempts": enrich_attempts, "status": "recovered"})
            self._log_step(
                session,
                run_id,
                level="info",
                step="enrichment",
                message="Enrichment completed",
                payload={
                    "run_id": run_id,
                    "attempts": enrich_attempts,
                    "recovered": enrich_attempts > 1,
                },
                duration_ms=self._elapsed_ms(enrich_started),
            )

            dedup_started = time.perf_counter()
            dedup_count, dedup_attempts = self._run_step_with_recovery(
                session=session,
                run_id=run_id,
                step="dedup",
                fn=lambda: self._deduplicate(session=session),
            )
            if dedup_attempts > 1:
                recovery_retry_attempts += dedup_attempts - 1
                recovery_events.append({"step": "dedup", "attempts": dedup_attempts, "status": "recovered"})
            self._log_step(
                session,
                run_id,
                level="info",
                step="dedup",
                message="Dedup completed",
                payload={
                    "duplicates": dedup_count,
                    "attempts": dedup_attempts,
                    "recovered": dedup_attempts > 1,
                },
                duration_ms=self._elapsed_ms(dedup_started),
            )

            ranking_started = time.perf_counter()
            (selected, generated_post_id), ranking_attempts = self._run_step_with_recovery(
                session=session,
                run_id=run_id,
                step="post_generation",
                fn=lambda: self._rank_and_generate_post(
                    session=session,
                    run_id=run_id,
                    force_post=force_post,
                    output_language=output_language,
                ),
            )
            if ranking_attempts > 1:
                recovery_retry_attempts += ranking_attempts - 1
                recovery_events.append({"step": "post_generation", "attempts": ranking_attempts, "status": "recovered"})
            self._log_step(
                session,
                run_id,
                level="info",
                step="post_generation",
                message="Post generation stage completed",
                payload={
                    "selected_count": len(selected),
                    "generated_post_id": generated_post_id,
                    "attempts": ranking_attempts,
                    "recovered": ranking_attempts > 1,
                },
                duration_ms=self._elapsed_ms(ranking_started),
            )
        except StepRecoveryExhaustedError as exc:
            session.rollback()
            run_error = str(exc)
            recovery_retry_attempts += max(0, exc.attempts - 1)
            recovery_events.append(
                {
                    "step": exc.step,
                    "attempts": exc.attempts,
                    "status": "failed",
                    "error": str(exc.last_error),
                }
            )
            logger.exception(
                "pipeline_run_failed",
                run_id=run_id,
                failed_step=exc.step,
                attempts=exc.attempts,
            )
        except Exception as exc:
            session.rollback()
            run_error = str(exc)
            logger.exception("pipeline_run_failed", run_id=run_id)
        finally:
            finished_at = datetime.now(timezone.utc)
            run_db = session.get(PipelineRun, run_id) or run

            run_db.finished_at = finished_at
            run_db.duration_ms = int((finished_at - started_at).total_seconds() * 1000)
            run_db.items_ingested = ingest_result["items_ingested"]
            run_db.items_normalized = normalized_count
            run_db.duplicates_count = dedup_count
            run_db.selected_count = len(selected)
            run_db.errors_count = ingest_result["errors_count"] + (1 if run_error else 0)
            run_db.status = RunStatus.FAILED if run_error else RunStatus.SUCCESS
            run_db.summary_json = {
                "sources": ingest_result["sources"],
                "generated_post_id": generated_post_id,
                "error": run_error,
                "output_language": (output_language or settings.daily_post_language),
                "recovery": {
                    "events": recovery_events,
                    "total_retry_attempts": recovery_retry_attempts,
                    "recovered_steps": sum(1 for event in recovery_events if event.get("status") == "recovered"),
                    "failed_steps": sum(1 for event in recovery_events if event.get("status") == "failed"),
                },
            }

            if run_error:
                session.add(
                    PipelineLog(
                        run_id=run_id,
                        level="error",
                        step="run",
                        source_id=None,
                        message="Pipeline failed",
                        payload_json={"error": run_error},
                        duration_ms=None,
                    )
                )

            session.add(run_db)
            session.commit()
            session.refresh(run_db)
            run = run_db
            session.close()

        return PipelineOutcome(
            run_id=run_id,
            status=run.status.value,
            items_ingested=run.items_ingested,
            items_normalized=run.items_normalized,
            duplicates_count=run.duplicates_count,
            selected_count=run.selected_count,
            errors_count=run.errors_count,
            generated_post_id=generated_post_id,
        )

    @staticmethod
    def _elapsed_ms(start_time: float) -> int:
        return int((time.perf_counter() - start_time) * 1000)

    @staticmethod
    def _serialize_selected_news(articles: list[Article]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for article in articles:
            rows.append(
                {
                    "article_id": article.id,
                    "title": article.title,
                    "url": article.url,
                    "summary": article.summary or article.full_text or "",
                    "topic": article.topic.value if hasattr(article.topic, "value") else str(article.topic),
                    "language": article.language,
                    "published_at": article.published_at.isoformat() if article.published_at else None,
                }
            )
        return rows

    @staticmethod
    def _source_is_due(source: Source, now: datetime) -> tuple[bool, datetime | None]:
        if source.polling_minutes <= 0:
            return True, None
        if source.last_fetched_at is None:
            return True, None

        last_fetched = source.last_fetched_at
        if last_fetched.tzinfo is None:
            last_fetched = last_fetched.replace(tzinfo=timezone.utc)

        next_due = last_fetched + timedelta(minutes=source.polling_minutes)
        return now >= next_due, next_due

    @staticmethod
    def _should_retry_source_result(result: ConnectorResult) -> bool:
        # Retry only when connector failed and produced nothing new.
        return bool(result.errors) and not result.records

    def _retry_policy_for_source(self, source: Source) -> RetryPolicy:
        source_max_retries = int(source.config_json.get("max_retries", settings.connector_max_retries))
        source_initial_delay = float(
            source.config_json.get("retry_initial_delay_seconds", settings.connector_retry_initial_delay_seconds)
        )
        source_backoff = float(
            source.config_json.get("retry_backoff_multiplier", settings.connector_retry_backoff_multiplier)
        )
        source_max_delay = float(
            source.config_json.get("retry_max_delay_seconds", settings.connector_retry_max_delay_seconds)
        )
        return RetryPolicy(
            max_retries=max(1, source_max_retries),
            initial_delay_seconds=max(0.1, source_initial_delay),
            backoff_multiplier=max(1.0, source_backoff),
            max_delay_seconds=max(0.1, source_max_delay),
        )

    def _pipeline_step_retry_policy(self) -> RetryPolicy:
        return RetryPolicy(
            max_retries=max(1, settings.pipeline_step_max_retries),
            initial_delay_seconds=max(0.1, settings.pipeline_step_retry_initial_delay_seconds),
            backoff_multiplier=max(1.0, settings.pipeline_step_retry_backoff_multiplier),
            max_delay_seconds=max(0.1, settings.pipeline_step_retry_max_delay_seconds),
        )

    def _run_step_with_recovery(
        self,
        *,
        session: Session,
        run_id: str,
        step: str,
        fn: Callable[[], Any],
    ) -> tuple[Any, int]:
        policy = self._pipeline_step_retry_policy()

        for attempt in range(1, policy.max_retries + 1):
            try:
                result = fn()
                if attempt > 1:
                    self._log_step(
                        session,
                        run_id,
                        level="info",
                        step=step,
                        message=f"Step recovered after retry: {step}",
                        payload={
                            "recovery": True,
                            "attempt": attempt,
                            "max_retries": policy.max_retries,
                        },
                    )
                    session.commit()
                return result, attempt
            except Exception as exc:
                session.rollback()
                will_retry = attempt < policy.max_retries
                self._log_step(
                    session,
                    run_id,
                    level="warning" if will_retry else "error",
                    step=step,
                    message=f"Step attempt failed: {step}",
                    payload={
                        "recovery": True,
                        "attempt": attempt,
                        "max_retries": policy.max_retries,
                        "error": str(exc),
                        "will_retry": will_retry,
                    },
                )
                session.commit()

                if not will_retry:
                    raise StepRecoveryExhaustedError(step=step, attempts=attempt, last_error=exc) from exc

                delay_seconds = policy.delay_for_attempt(attempt)
                self._log_step(
                    session,
                    run_id,
                    level="info",
                    step=step,
                    message=f"Step retry scheduled: {step}",
                    payload={
                        "recovery": True,
                        "attempt": attempt,
                        "max_retries": policy.max_retries,
                        "retry_delay_seconds": delay_seconds,
                    },
                )
                session.commit()
                time.sleep(delay_seconds)

        raise RuntimeError(f"unreachable recovery branch for step: {step}")

    def _ingest_sources(self, *, session: Session, run_id: str) -> dict[str, Any]:
        sources = session.scalars(select(Source).where(Source.enabled.is_(True))).all()

        ingested_count = 0
        errors_count = 0
        source_summaries = []
        now = datetime.now(timezone.utc)

        for source in sources:
            step_start = time.perf_counter()
            due, next_due = self._source_is_due(source, now)
            if not due:
                payload = {
                    "polling_minutes": source.polling_minutes,
                    "last_fetched_at": source.last_fetched_at.isoformat() if source.last_fetched_at else None,
                    "next_due_at": next_due.isoformat() if next_due else None,
                }
                source_summaries.append(
                    {
                        "source_id": source.id,
                        "source_name": source.name,
                        "ingested": 0,
                        "warnings": [],
                        "errors": [],
                        "attempts": 0,
                        "retry_history": [],
                        "skipped": True,
                        "skip_reason": "polling_window_not_due",
                        "next_due_at": payload["next_due_at"],
                    }
                )
                self._log_step(
                    session,
                    run_id,
                    level="info",
                    step="ingestion",
                    source_id=source.id,
                    message=f"Source skipped: {source.name}",
                    payload=payload,
                    duration_ms=self._elapsed_ms(step_start),
                )
                continue

            connector_result = ConnectorResult()
            retry_policy = self._retry_policy_for_source(source)
            retry_history: list[dict[str, Any]] = []
            attempts = 0

            for attempt in range(1, retry_policy.max_retries + 1):
                attempts = attempt
                if source.source_type == SourceType.RSS:
                    connector_result = fetch_rss(
                        source.config_json,
                        source_name=source.name,
                        auth_config=source.auth_json,
                    )
                elif source.source_type == SourceType.SCRAPE:
                    connector_result = fetch_scrape(
                        source.config_json,
                        source_name=source.name,
                        auth_config=source.auth_json,
                    )
                elif source.source_type == SourceType.X:
                    connector_result = fetch_x(
                        source.config_json,
                        source_name=source.name,
                        auth_config=source.auth_json,
                    )
                elif source.source_type == SourceType.GROK:
                    connector_result = fetch_grok(
                        source.config_json,
                        source_name=source.name,
                        auth_config=source.auth_json,
                    )
                else:
                    connector_result = ConnectorResult(errors=[f"Unknown source type: {source.source_type}"])

                retry_history.append(
                    {
                        "attempt": attempt,
                        "records": len(connector_result.records),
                        "warnings": connector_result.warnings,
                        "errors": connector_result.errors,
                    }
                )

                if not self._should_retry_source_result(connector_result):
                    break

                if attempt >= retry_policy.max_retries:
                    break

                delay_seconds = retry_policy.delay_for_attempt(attempt)
                self._log_step(
                    session,
                    run_id,
                    level="warning",
                    step="ingestion",
                    source_id=source.id,
                    message=f"Retrying source after connector error: {source.name}",
                    payload={
                        "attempt": attempt,
                        "max_retries": retry_policy.max_retries,
                        "retry_delay_seconds": delay_seconds,
                        "errors": connector_result.errors,
                    },
                )
                time.sleep(delay_seconds)

            for record in connector_result.records:
                raw_item = RawItem(
                    source_id=source.id,
                    run_id=run_id,
                    external_id=record.external_id,
                    title=record.title,
                    url=record.url,
                    normalized_url=normalize_url(record.url),
                    published_at=record.published_at,
                    author=record.author,
                    summary=record.summary,
                    raw_payload=record.payload,
                )
                session.add(raw_item)
                ingested_count += 1

            if connector_result.source_config_updates:
                config = dict(source.config_json)
                config.update(connector_result.source_config_updates)
                source.config_json = config

            source.last_fetched_at = datetime.now(timezone.utc)
            errors_count += len(connector_result.errors)

            source_summaries.append(
                {
                    "source_id": source.id,
                    "source_name": source.name,
                    "ingested": len(connector_result.records),
                    "warnings": connector_result.warnings,
                    "errors": connector_result.errors,
                    "attempts": attempts,
                    "retry_history": retry_history,
                    "skipped": False,
                }
            )

            for warning in connector_result.warnings:
                self._log_step(
                    session,
                    run_id,
                    level="warning",
                    step="ingestion",
                    source_id=source.id,
                    message=warning,
                )
            for err in connector_result.errors:
                self._log_step(
                    session,
                    run_id,
                    level="error",
                    step="ingestion",
                    source_id=source.id,
                    message=err,
                )

            self._log_step(
                session,
                run_id,
                level="info",
                step="ingestion",
                source_id=source.id,
                message=f"Source ingested: {source.name}",
                payload={
                    "records": len(connector_result.records),
                    "attempts": attempts,
                    "warnings_count": len(connector_result.warnings),
                    "errors_count": len(connector_result.errors),
                    "retry_history": retry_history,
                },
                duration_ms=self._elapsed_ms(step_start),
            )

        session.commit()
        return {
            "items_ingested": ingested_count,
            "errors_count": errors_count,
            "sources": source_summaries,
        }

    def _normalize_raw_items(self, *, session: Session, run_id: str) -> int:
        raw_items = session.scalars(select(RawItem).where(RawItem.run_id == run_id)).all()
        sources_by_id = {
            s.id: s
            for s in session.scalars(select(Source).where(Source.id.in_({item.source_id for item in raw_items}))).all()
        }

        created = 0
        for raw in raw_items:
            source = sources_by_id.get(raw.source_id)
            source_tags = (source.tags_json or []) if source else []
            topic_hint = self._topic_from_tags(source_tags)

            article = Article(
                source_id=raw.source_id,
                raw_item_id=raw.id,
                title=raw.title,
                url=raw.url,
                normalized_url=raw.normalized_url,
                canonical_domain=canonical_domain(raw.normalized_url),
                published_at=raw.published_at,
                author=raw.author,
                summary=raw.summary,
                full_text=None,
                language=settings.default_language,
                tags_json=source_tags,
                entities_json=None,
                topic=topic_hint,
                sentiment=None,
                status=ArticleStatus.NEW,
            )
            session.add(article)
            created += 1

        session.commit()
        return created

    @staticmethod
    def _topic_from_tags(tags: list[str]) -> Topic:
        tag_set = {t.lower() for t in tags}
        if tag_set.intersection(
            {
                "av",
                "autonomous",
                "autonomous vehicle",
                "autonomous vehicles",
                "self-driving",
                "self driving",
                "adas",
                "otonom",
            }
        ):
            return Topic.AV
        if tag_set.intersection(
            {
                "vehicle software",
                "vehicle_software",
                "software-defined vehicle",
                "software defined vehicle",
                "vehicle os",
                "automotive software",
                "ota",
            }
        ):
            return Topic.VEHICLE_SOFTWARE
        if tag_set.intersection(
            {
                "bms",
                "battery management system",
                "battery management",
                "batarya yonetim sistemi",
                "batarya yönetim sistemi",
            }
        ):
            return Topic.BMS
        if "battery" in tag_set or "batteries" in tag_set:
            return Topic.BATTERY
        if "sdv" in tag_set:
            return Topic.SDV
        if "ev" in tag_set or "electric" in tag_set:
            return Topic.EV
        return Topic.OTHER

    def _enrich_articles(self, *, session: Session, run_id: str) -> None:
        articles = session.scalars(
            select(Article)
            .join(RawItem, Article.raw_item_id == RawItem.id)
            .where(RawItem.run_id == run_id)
            .order_by(Article.id.asc())
            .limit(settings.max_enrich_items_per_run)
        ).all()

        for article in articles:
            enrich_article(session, article)
            session.add(article)

        session.commit()

    def _deduplicate(self, *, session: Session) -> int:
        cutoff = datetime.now(timezone.utc) - timedelta(days=3)
        articles = session.scalars(
            select(Article)
            .where(Article.created_at >= cutoff)
            .where(Article.status != ArticleStatus.IGNORED)
            .order_by(Article.published_at.asc().nulls_last(), Article.id.asc())
        ).all()

        if not articles:
            return 0

        for article in articles:
            article.cluster_id = None
            if article.status != ArticleStatus.IGNORED:
                article.status = ArticleStatus.NEW

        session.flush()

        candidates = [
            DedupCandidate(
                article_id=article.id,
                normalized_url=article.normalized_url,
                title=article.title,
                content=(article.full_text or article.summary or article.title),
                published_at=article.published_at,
            )
            for article in articles
        ]

        clusters, feature_map = cluster_candidates(candidates, embedder=self._get_embedder())
        article_by_id = {article.id: article for article in articles}

        existing_clusters = session.scalars(
            select(DedupCluster).where(DedupCluster.created_at >= cutoff)
        ).all()
        for cluster in existing_clusters:
            session.delete(cluster)
        session.flush()

        duplicates = 0
        for cluster_result in clusters:
            reasons_text = []
            for reasons in cluster_result.reasons.values():
                reasons_text.extend(reasons)
            method_summary = ", ".join(sorted(set(reasons_text))) or "single"

            cluster = DedupCluster(
                primary_article_id=cluster_result.primary_article_id,
                method_summary=method_summary,
            )
            session.add(cluster)
            session.flush()

            for article_id in cluster_result.member_ids:
                article = article_by_id[article_id]
                feature = feature_map[article_id]
                article.cluster_id = cluster.id
                article.simhash_value = f"{feature.simhash_value:016x}"
                article.content_fingerprint = feature.content_fingerprint
                article.embedding = serialize_embedding(feature.embedding)
                if article_id == cluster_result.primary_article_id:
                    if article.status != ArticleStatus.IGNORED:
                        article.status = ArticleStatus.NEW
                else:
                    article.status = ArticleStatus.DUPLICATE
                    duplicates += 1

            cluster.primary_article_id = cluster_result.primary_article_id
            session.add(cluster)

        session.commit()
        return duplicates

    def _rank_and_generate_post(
        self,
        *,
        session: Session,
        run_id: str,
        force_post: bool,
        output_language: str | None,
    ) -> tuple[list[Article], int | None]:
        now = datetime.now(timezone.utc)
        today = now.date()

        existing_post = session.scalar(select(DailyPost).where(DailyPost.post_date == today))
        if existing_post and not force_post:
            existing_items = session.scalars(
                select(DailyPostItem)
                .where(DailyPostItem.post_id == existing_post.id)
                .order_by(DailyPostItem.position.asc())
            ).all()
            selected_existing = []
            for item in existing_items:
                article = session.get(Article, item.article_id)
                if article:
                    selected_existing.append(article)
            selected_language = (output_language or settings.daily_post_language).lower()
            try:
                get_newsletter_store().upsert_pipeline_draft(
                    run_id=run_id,
                    post_date=existing_post.post_date,
                    daily_post_id=existing_post.id,
                    output_language=selected_language,
                    headline=existing_post.headline,
                    content_markdown=existing_post.content_markdown,
                    content_text=existing_post.content_text,
                    selected_news=self._serialize_selected_news(selected_existing),
                )
            except Exception as exc:
                logger.warning(
                    "newsletter_draft_persist_failed",
                    run_id=run_id,
                    daily_post_id=existing_post.id,
                    error=str(exc),
                )
            return [], existing_post.id

        horizon = now - timedelta(hours=24)

        articles = session.scalars(
            select(Article)
            .where(Article.status != ArticleStatus.IGNORED)
            .where(Article.published_at.is_(None) | (Article.published_at >= horizon))
            .order_by(Article.published_at.desc().nullslast())
        ).all()

        cluster_rows = session.scalars(select(DedupCluster)).all()
        cluster_primary = {cluster.id: cluster.primary_article_id for cluster in cluster_rows}
        cluster_sizes: dict[int, int] = {}
        for article in articles:
            if article.cluster_id is None:
                cluster_sizes[article.id] = 1
            else:
                cluster_sizes[article.cluster_id] = cluster_sizes.get(article.cluster_id, 0) + 1

        primary_articles: list[Article] = []
        article_cluster_sizes: dict[int, int] = {}
        for article in articles:
            if article.cluster_id is None:
                primary_articles.append(article)
                article_cluster_sizes[article.id] = 1
                continue

            primary_id = cluster_primary.get(article.cluster_id)
            if primary_id == article.id:
                primary_articles.append(article)
                article_cluster_sizes[article.id] = cluster_sizes.get(article.cluster_id, 1)

        selected = select_top_articles(
            primary_articles,
            cluster_sizes=article_cluster_sizes,
            now=now,
            min_items=settings.daily_items_min,
            max_items=settings.daily_items_max,
            desired_items=settings.daily_items,
        )

        if not selected:
            self._log_step(
                session,
                run_id,
                level="warning",
                step="ranking",
                message="No eligible primary articles found in the last 24h",
            )
            return [], None

        if existing_post and force_post:
            session.delete(existing_post)
            session.flush()

        selected_language = (output_language or settings.daily_post_language).lower()
        generated = generate_daily_post(selected, language=selected_language)
        daily_post = DailyPost(
            post_date=today,
            headline=generated.headline,
            content_markdown=generated.markdown,
            content_text=generated.text,
            generated_by=generated.provider,
            metadata_json={
                "run_id": run_id,
                "selected_article_ids": [article.id for article in selected],
                "prompt_snapshot": generated.prompt_snapshot,
                "output_language": selected_language,
            },
        )
        session.add(daily_post)
        session.flush()

        for idx, article in enumerate(selected, start=1):
            article.status = ArticleStatus.SELECTED
            session.add(
                DailyPostItem(
                    post_id=daily_post.id,
                    article_id=article.id,
                    position=idx,
                    rationale=f"rank={article.relevance_score}",
                )
            )

        session.commit()
        try:
            get_newsletter_store().upsert_pipeline_draft(
                run_id=run_id,
                post_date=daily_post.post_date,
                daily_post_id=daily_post.id,
                output_language=selected_language,
                headline=daily_post.headline,
                content_markdown=daily_post.content_markdown,
                content_text=daily_post.content_text,
                selected_news=self._serialize_selected_news(selected),
            )
        except Exception as exc:
            logger.warning(
                "newsletter_draft_persist_failed",
                run_id=run_id,
                daily_post_id=daily_post.id,
                error=str(exc),
            )
        return selected, daily_post.id

    def _log_step(
        self,
        session: Session,
        run_id: str,
        *,
        level: str,
        step: str,
        message: str,
        payload: dict[str, Any] | None = None,
        source_id: int | None = None,
        duration_ms: int | None = None,
    ) -> None:
        event = {
            "run_id": run_id,
            "level": level,
            "step": step,
            "source_id": source_id,
            "message": message,
            "payload": payload,
            "duration_ms": duration_ms,
        }

        if level.lower() == "error":
            logger.error("pipeline_step", **event)
        elif level.lower() == "warning":
            logger.warning("pipeline_step", **event)
        else:
            logger.info("pipeline_step", **event)

        session.add(
            PipelineLog(
                run_id=run_id,
                level=level,
                step=step,
                source_id=source_id,
                message=message,
                payload_json=payload,
                duration_ms=duration_ms,
            )
        )
        session.flush()


_pipeline_service: PipelineService | None = None



def get_pipeline_service() -> PipelineService:
    global _pipeline_service
    if _pipeline_service is None:
        _pipeline_service = PipelineService()
    return _pipeline_service
