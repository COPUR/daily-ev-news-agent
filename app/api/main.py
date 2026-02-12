from __future__ import annotations

from collections import defaultdict
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from threading import Thread
from typing import Any
import uuid

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import func, select, text

from app.api.schemas import (
    ArticleRead,
    ArticleStatusUpdate,
    ClusterRead,
    ConfigParamRead,
    ConfigParamUpdate,
    DailyPostItemRead,
    DailyPostRead,
    HealthRead,
    MetricsPoint,
    PaginatedArticleRead,
    PaginatedPipelineLogRead,
    PaginatedPipelineRunRead,
    PipelineLogRead,
    PipelineRunRead,
    PipelineRunRequest,
    PipelineRunResponse,
    NewsletterDocumentRead,
    NewsletterPostToXRequest,
    NewsletterRefineRequest,
    NewsletterRollbackRequest,
    NewsletterSaveDraftRequest,
    NewsletterStatusUpdateRequest,
    NewsletterVersionRead,
    PaginatedNewsletterDocumentRead,
    PaginatedNewsletterVersionRead,
    RecoveryMetricsRead,
    RecoveryStepMetricsRead,
    RunMetricsPoint,
    SecretRead,
    SecretUpdate,
    SourceHealthRead,
    SourceCreate,
    SourceRead,
    SourceUpdate,
    SystemMetricsRead,
)
from app.core.enums import ArticleStatus, NewsletterStatus, RunStatus, RunTrigger, Topic
from app.core.config import get_settings
from app.core.logging import configure_logging, get_logger
from app.db.init_db import init_db
from app.db.models import Article, DailyPost, DailyPostItem, DedupCluster, PipelineLog, PipelineRun, Source
from app.db.session import SessionLocal
from app.services.pipeline import get_pipeline_service
from app.services.newsletter_documents import NewsletterDocumentError, get_newsletter_store
from app.services.runtime_admin import clear_secret, list_config_items, list_secrets, update_config_item, set_secret
from app.services.scheduler import start_scheduler, stop_scheduler

settings = get_settings()
configure_logging(settings.log_level)
logger = get_logger(__name__)


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    with SessionLocal() as session:
        stale_runs = session.scalars(select(PipelineRun).where(PipelineRun.status == RunStatus.RUNNING)).all()
        for run in stale_runs:
            finished_at = datetime.now(timezone.utc)
            if run.started_at and run.started_at.tzinfo is None:
                finished_at = finished_at.replace(tzinfo=None)

            run.status = RunStatus.FAILED
            run.finished_at = finished_at
            if run.started_at:
                run.duration_ms = int((run.finished_at - run.started_at).total_seconds() * 1000)
            summary = dict(run.summary_json or {})
            summary["error"] = "Run interrupted by API restart"
            run.summary_json = summary
            session.add(run)
        if stale_runs:
            session.commit()
    start_scheduler()
    try:
        yield
    finally:
        stop_scheduler()


app = FastAPI(title=settings.app_name, version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health", response_model=HealthRead)
def health() -> HealthRead:
    with SessionLocal() as session:
        try:
            session.execute(text("SELECT 1"))
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f"DB unavailable: {exc}") from exc
    return HealthRead(status="ok", app=settings.app_name, utc_time=datetime.now(timezone.utc))


@app.get("/system/config", response_model=list[ConfigParamRead])
def system_config() -> list[ConfigParamRead]:
    rows = list_config_items()
    return [ConfigParamRead(**row) for row in rows]


@app.put("/system/config/{key}", response_model=ConfigParamRead)
def update_system_config(key: str, payload: ConfigParamUpdate) -> ConfigParamRead:
    try:
        row = update_config_item(key, payload.value)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if key in {"DAILY_POST_HOUR_UTC", "DAILY_POST_MINUTE_UTC"}:
        stop_scheduler()
        start_scheduler()

    return ConfigParamRead(**row)


@app.get("/system/secrets", response_model=list[SecretRead])
def system_secrets() -> list[SecretRead]:
    rows = list_secrets()
    return [SecretRead(**row) for row in rows]


@app.put("/system/secrets/{key}", response_model=SecretRead)
def update_system_secret(key: str, payload: SecretUpdate) -> SecretRead:
    try:
        row = set_secret(key, payload.value)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return SecretRead(**row)


@app.delete("/system/secrets/{key}", response_model=SecretRead)
def delete_system_secret(key: str) -> SecretRead:
    try:
        row = clear_secret(key)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return SecretRead(**row)


@app.get("/sources", response_model=list[SourceRead])
def list_sources() -> list[SourceRead]:
    with SessionLocal() as session:
        rows = session.scalars(select(Source).order_by(Source.id.asc())).all()
        return [SourceRead.model_validate(row) for row in rows]


@app.get("/sources/health", response_model=list[SourceHealthRead])
def source_health(window: int = Query(default=50, ge=5, le=500)) -> list[SourceHealthRead]:
    with SessionLocal() as session:
        sources = session.scalars(select(Source).order_by(Source.id.asc())).all()
        rows: list[SourceHealthRead] = []

        for source in sources:
            logs = session.scalars(
                select(PipelineLog)
                .where(PipelineLog.source_id == source.id)
                .where(PipelineLog.step == "ingestion")
                .order_by(PipelineLog.ts.desc())
                .limit(window)
            ).all()

            success_count = 0
            skipped_count = 0
            warning_count = 0
            error_count = 0
            last_error: str | None = None

            for log in logs:
                if log.level == "info" and log.message.startswith("Source ingested"):
                    success_count += 1
                elif log.level == "info" and log.message.startswith("Source skipped"):
                    skipped_count += 1
                elif log.level == "warning":
                    warning_count += 1
                elif log.level == "error":
                    error_count += 1
                    if last_error is None:
                        last_error = log.message

            denominator = success_count + error_count
            success_rate = (success_count / denominator) if denominator > 0 else None

            rows.append(
                SourceHealthRead(
                    source_id=source.id,
                    source_name=source.name,
                    enabled=source.enabled,
                    last_fetched_at=source.last_fetched_at,
                    polling_minutes=source.polling_minutes,
                    success_count=success_count,
                    skipped_count=skipped_count,
                    warning_count=warning_count,
                    error_count=error_count,
                    success_rate=round(success_rate, 4) if success_rate is not None else None,
                    last_error=last_error,
                )
            )

        return rows


@app.post("/sources", response_model=SourceRead)
def create_source(payload: SourceCreate) -> SourceRead:
    with SessionLocal() as session:
        if session.scalar(select(Source).where(Source.name == payload.name)):
            raise HTTPException(status_code=409, detail="Source name already exists")

        source = Source(**payload.model_dump())
        session.add(source)
        session.commit()
        session.refresh(source)
        return SourceRead.model_validate(source)


@app.put("/sources/{source_id}", response_model=SourceRead)
def update_source(source_id: int, payload: SourceUpdate) -> SourceRead:
    with SessionLocal() as session:
        source = session.get(Source, source_id)
        if not source:
            raise HTTPException(status_code=404, detail="Source not found")

        updates = payload.model_dump(exclude_unset=True)
        for key, value in updates.items():
            setattr(source, key, value)

        session.add(source)
        session.commit()
        session.refresh(source)
        return SourceRead.model_validate(source)


@app.post("/sources/{source_id}/toggle", response_model=SourceRead)
def toggle_source(source_id: int, enabled: bool = Query(...)) -> SourceRead:
    with SessionLocal() as session:
        source = session.get(Source, source_id)
        if not source:
            raise HTTPException(status_code=404, detail="Source not found")
        source.enabled = enabled
        session.add(source)
        session.commit()
        session.refresh(source)
        return SourceRead.model_validate(source)


@app.delete("/sources/{source_id}")
def delete_source(source_id: int) -> dict[str, Any]:
    with SessionLocal() as session:
        source = session.get(Source, source_id)
        if not source:
            raise HTTPException(status_code=404, detail="Source not found")
        session.delete(source)
        session.commit()
        return {"deleted": True, "source_id": source_id}


@app.get("/articles", response_model=list[ArticleRead])
def list_articles(
    topic: str | None = None,
    status: str | None = None,
    search: str | None = None,
    source_id: int | None = None,
    limit: int = Query(default=200, ge=1, le=1000),
) -> list[ArticleRead]:
    with SessionLocal() as session:
        stmt = _article_filtered_stmt(topic=topic, status=status, search=search, source_id=source_id)
        stmt = stmt.order_by(Article.created_at.desc()).limit(limit)
        rows = session.scalars(stmt).all()
        return [ArticleRead.model_validate(row) for row in rows]


@app.get("/articles/page", response_model=PaginatedArticleRead)
def list_articles_page(
    topic: str | None = None,
    status: str | None = None,
    search: str | None = None,
    source_id: int | None = None,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> PaginatedArticleRead:
    with SessionLocal() as session:
        filtered_stmt = _article_filtered_stmt(topic=topic, status=status, search=search, source_id=source_id)
        count_stmt = select(func.count()).select_from(filtered_stmt.subquery())
        total = session.scalar(count_stmt) or 0

        paged_stmt = filtered_stmt.order_by(Article.created_at.desc()).limit(limit).offset(offset)
        rows = session.scalars(paged_stmt).all()
        items = [ArticleRead.model_validate(row) for row in rows]

        return PaginatedArticleRead(
            items=items,
            total=total,
            limit=limit,
            offset=offset,
            has_more=(offset + len(items)) < total,
        )


@app.patch("/articles/{article_id}/status", response_model=ArticleRead)
def update_article_status(article_id: int, payload: ArticleStatusUpdate) -> ArticleRead:
    with SessionLocal() as session:
        row = session.get(Article, article_id)
        if not row:
            raise HTTPException(status_code=404, detail="Article not found")
        row.status = payload.status
        session.add(row)
        session.commit()
        session.refresh(row)
        return ArticleRead.model_validate(row)


@app.get("/clusters/{cluster_id}", response_model=ClusterRead)
def get_cluster(cluster_id: int) -> ClusterRead:
    with SessionLocal() as session:
        cluster = session.get(DedupCluster, cluster_id)
        if not cluster:
            raise HTTPException(status_code=404, detail="Cluster not found")

        article_ids = session.scalars(
            select(Article.id).where(Article.cluster_id == cluster_id).order_by(Article.id.asc())
        ).all()
        return ClusterRead(
            cluster_id=cluster.id,
            primary_article_id=cluster.primary_article_id,
            article_ids=list(article_ids),
        )


@app.post("/pipeline/run", response_model=PipelineRunResponse)
def trigger_pipeline(payload: PipelineRunRequest) -> PipelineRunResponse:
    outcome = get_pipeline_service().run(
        force_post=payload.force_post,
        output_language=payload.output_language,
    )
    return PipelineRunResponse(**outcome.__dict__)


def _run_pipeline_background(*, run_id: str, force_post: bool, output_language: str | None) -> None:
    try:
        get_pipeline_service().run(
            trigger=RunTrigger.API,
            force_post=force_post,
            output_language=output_language,
            run_id=run_id,
        )
    except Exception as exc:  # pragma: no cover - defensive background safety
        logger.exception(
            "pipeline_background_run_failed",
            run_id=run_id,
            error=str(exc),
        )


@app.post("/pipeline/run/async", response_model=PipelineRunResponse, status_code=202)
def trigger_pipeline_async(payload: PipelineRunRequest) -> PipelineRunResponse:
    run_id = str(uuid.uuid4())
    thread = Thread(
        target=_run_pipeline_background,
        kwargs={
            "run_id": run_id,
            "force_post": payload.force_post,
            "output_language": payload.output_language,
        },
        daemon=True,
    )
    thread.start()
    return PipelineRunResponse(
        run_id=run_id,
        status="running",
        items_ingested=0,
        items_normalized=0,
        duplicates_count=0,
        selected_count=0,
        errors_count=0,
        generated_post_id=None,
    )


@app.post("/pipeline/runs/{run_id}/recover", response_model=PipelineRunResponse)
def recover_pipeline_run(run_id: str) -> PipelineRunResponse:
    with SessionLocal() as session:
        prior_run = session.get(PipelineRun, run_id)
        if not prior_run:
            raise HTTPException(status_code=404, detail="Run not found")
        prior_summary = prior_run.summary_json or {}
        output_language = prior_summary.get("output_language")

    outcome = get_pipeline_service().run(
        trigger=RunTrigger.API,
        force_post=False,
        output_language=output_language,
    )
    return PipelineRunResponse(**outcome.__dict__)


@app.get("/pipeline/runs", response_model=list[PipelineRunRead])
def list_pipeline_runs(limit: int = Query(default=100, ge=1, le=500)) -> list[PipelineRunRead]:
    with SessionLocal() as session:
        rows = session.scalars(select(PipelineRun).order_by(PipelineRun.started_at.desc()).limit(limit)).all()
        return [PipelineRunRead.model_validate(row) for row in rows]


@app.get("/pipeline/runs/page", response_model=PaginatedPipelineRunRead)
def list_pipeline_runs_page(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> PaginatedPipelineRunRead:
    with SessionLocal() as session:
        total = session.scalar(select(func.count()).select_from(PipelineRun)) or 0
        rows = session.scalars(
            select(PipelineRun).order_by(PipelineRun.started_at.desc()).limit(limit).offset(offset)
        ).all()
        items = [PipelineRunRead.model_validate(row) for row in rows]
        return PaginatedPipelineRunRead(
            items=items,
            total=total,
            limit=limit,
            offset=offset,
            has_more=(offset + len(items)) < total,
        )


@app.get("/pipeline/runs/{run_id}/logs", response_model=list[PipelineLogRead])
def list_pipeline_logs(run_id: str) -> list[PipelineLogRead]:
    with SessionLocal() as session:
        rows = session.scalars(select(PipelineLog).where(PipelineLog.run_id == run_id).order_by(PipelineLog.ts.asc())).all()
        return [PipelineLogRead.model_validate(row) for row in rows]


@app.get("/pipeline/runs/{run_id}/logs/page", response_model=PaginatedPipelineLogRead)
def list_pipeline_logs_page(
    run_id: str,
    level: str | None = Query(default=None, pattern="^(info|warning|error)$"),
    limit: int = Query(default=200, ge=1, le=2000),
    offset: int = Query(default=0, ge=0),
) -> PaginatedPipelineLogRead:
    with SessionLocal() as session:
        filtered_stmt = select(PipelineLog).where(PipelineLog.run_id == run_id)
        if level:
            filtered_stmt = filtered_stmt.where(PipelineLog.level == level)

        total = session.scalar(select(func.count()).select_from(filtered_stmt.subquery())) or 0
        rows = session.scalars(filtered_stmt.order_by(PipelineLog.ts.asc()).limit(limit).offset(offset)).all()
        items = [PipelineLogRead.model_validate(row) for row in rows]

        return PaginatedPipelineLogRead(
            items=items,
            total=total,
            limit=limit,
            offset=offset,
            has_more=(offset + len(items)) < total,
        )


@app.get("/system/logs/recent", response_model=list[PipelineLogRead])
def system_recent_logs(
    level: str | None = Query(default=None, pattern="^(info|warning|error)$"),
    limit: int = Query(default=200, ge=1, le=2000),
) -> list[PipelineLogRead]:
    with SessionLocal() as session:
        stmt = select(PipelineLog)
        if level:
            stmt = stmt.where(PipelineLog.level == level)
        stmt = stmt.order_by(PipelineLog.ts.desc()).limit(limit)
        rows = session.scalars(stmt).all()
        return [PipelineLogRead.model_validate(row) for row in rows]


@app.get("/system/metrics", response_model=SystemMetricsRead)
def system_metrics(days: int = Query(default=14, ge=1, le=90)) -> SystemMetricsRead:
    cutoff = datetime.now(timezone.utc) - timedelta(days=days - 1)
    with SessionLocal() as session:
        article_rows = session.execute(
            select(Article.created_at, Article.topic, Article.status).where(Article.created_at >= cutoff)
        ).all()
        run_rows = session.execute(
            select(PipelineRun.started_at, PipelineRun.status).where(PipelineRun.started_at >= cutoff)
        ).all()
        log_rows = session.execute(select(PipelineLog.level).where(PipelineLog.ts >= cutoff)).all()

    article_day_counts: dict[str, int] = defaultdict(int)
    run_day_counts: dict[str, dict[str, int]] = defaultdict(lambda: {"success": 0, "failed": 0})
    topic_counts: dict[str, int] = defaultdict(int)
    status_counts: dict[str, int] = defaultdict(int)
    level_counts: dict[str, int] = defaultdict(int)

    for created_at, topic, status in article_rows:
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=timezone.utc)
        day = created_at.date().isoformat()
        article_day_counts[day] += 1
        topic_counts[topic.value if hasattr(topic, "value") else str(topic)] += 1
        status_counts[status.value if hasattr(status, "value") else str(status)] += 1

    for started_at, status in run_rows:
        if started_at.tzinfo is None:
            started_at = started_at.replace(tzinfo=timezone.utc)
        day = started_at.date().isoformat()
        status_value = status.value if hasattr(status, "value") else str(status)
        if status_value == "success":
            run_day_counts[day]["success"] += 1
        else:
            run_day_counts[day]["failed"] += 1

    for (level,) in log_rows:
        level_counts[level] += 1

    ordered_days = [
        (cutoff + timedelta(days=i)).date().isoformat()
        for i in range(days)
    ]

    return SystemMetricsRead(
        days=days,
        articles_by_day=[MetricsPoint(label=day, value=article_day_counts.get(day, 0)) for day in ordered_days],
        runs_by_day=[
            RunMetricsPoint(
                label=day,
                success=run_day_counts.get(day, {}).get("success", 0),
                failed=run_day_counts.get(day, {}).get("failed", 0),
            )
            for day in ordered_days
        ],
        topic_distribution=[
            MetricsPoint(label=topic, value=count)
            for topic, count in sorted(topic_counts.items(), key=lambda x: x[1], reverse=True)
        ],
        status_distribution=[
            MetricsPoint(label=status, value=count)
            for status, count in sorted(status_counts.items(), key=lambda x: x[1], reverse=True)
        ],
        log_level_distribution=[
            MetricsPoint(label=level, value=count)
            for level, count in sorted(level_counts.items(), key=lambda x: x[1], reverse=True)
        ],
    )


@app.get("/system/recovery", response_model=RecoveryMetricsRead)
def system_recovery(days: int = Query(default=14, ge=1, le=90)) -> RecoveryMetricsRead:
    cutoff = datetime.now(timezone.utc) - timedelta(days=days - 1)
    with SessionLocal() as session:
        summary_rows = session.execute(
            select(PipelineRun.summary_json).where(PipelineRun.started_at >= cutoff)
        ).all()
    summaries = [summary for (summary,) in summary_rows]
    return _aggregate_recovery_metrics(summaries=summaries, days=days)


@app.get("/posts/latest", response_model=DailyPostRead | None)
def latest_post() -> DailyPostRead | None:
    with SessionLocal() as session:
        post = session.scalar(select(DailyPost).order_by(DailyPost.post_date.desc()).limit(1))
        if not post:
            return None
        return _build_post_response(session, post)


@app.get("/posts/{post_date}", response_model=DailyPostRead)
def post_by_date(post_date: str) -> DailyPostRead:
    with SessionLocal() as session:
        post = session.scalar(select(DailyPost).where(DailyPost.post_date == post_date))
        if not post:
            raise HTTPException(status_code=404, detail="Post not found")
        return _build_post_response(session, post)


@app.get("/newsletter/documents/latest", response_model=NewsletterDocumentRead | None)
def latest_newsletter_document() -> NewsletterDocumentRead | None:
    doc = get_newsletter_store().latest_document()
    if not doc:
        return None
    return NewsletterDocumentRead(**doc)


@app.get("/newsletter/documents/page", response_model=PaginatedNewsletterDocumentRead)
def list_newsletter_documents_page(
    status: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> PaginatedNewsletterDocumentRead:
    normalized_status = None
    if status:
        try:
            normalized_status = NewsletterStatus(status).value
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid newsletter status: {status}") from exc

    items, total = get_newsletter_store().list_documents(
        status=normalized_status,
        limit=limit,
        offset=offset,
    )
    return PaginatedNewsletterDocumentRead(
        items=[NewsletterDocumentRead(**row) for row in items],
        total=total,
        limit=limit,
        offset=offset,
        has_more=(offset + len(items)) < total,
    )


@app.get("/newsletter/documents/{document_id}", response_model=NewsletterDocumentRead)
def get_newsletter_document(document_id: str) -> NewsletterDocumentRead:
    doc = get_newsletter_store().get_document(document_id)
    if not doc:
        raise HTTPException(status_code=404, detail="Newsletter document not found")
    return NewsletterDocumentRead(**doc)


@app.get("/newsletter/documents/{document_id}/versions", response_model=PaginatedNewsletterVersionRead)
def list_newsletter_document_versions(
    document_id: str,
    collection_id: str | None = Query(default=None),
    language: str | None = Query(default=None, pattern="^(en|tr)$"),
    limit: int = Query(default=20, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> PaginatedNewsletterVersionRead:
    try:
        items, total = get_newsletter_store().list_versions(
            document_id=document_id,
            collection_id=collection_id,
            language=language,
            limit=limit,
            offset=offset,
        )
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return PaginatedNewsletterVersionRead(
        items=[NewsletterVersionRead(**row) for row in items],
        total=total,
        limit=limit,
        offset=offset,
        has_more=(offset + len(items)) < total,
    )


@app.post("/newsletter/documents/{document_id}/save-draft", response_model=NewsletterDocumentRead)
def save_newsletter_draft(document_id: str, payload: NewsletterSaveDraftRequest) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().save_draft(
            document_id=document_id,
            collection_id=payload.collection_id,
            language=payload.language,
            headline=payload.headline,
            content_markdown=payload.content_markdown,
            content_text=payload.content_text,
            tone=payload.tone,
            context_level=payload.context_level,
            note=payload.note,
        )
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.post("/newsletter/documents/{document_id}/refine", response_model=NewsletterDocumentRead)
def refine_newsletter_document(document_id: str, payload: NewsletterRefineRequest) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().refine_with_chatbot(
            document_id=document_id,
            collection_id=payload.collection_id,
            source_language=payload.source_language,
            target_language=payload.target_language,
            tone=payload.tone,
            context_level=payload.context_level,
            user_instruction=payload.user_instruction,
        )
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.post("/newsletter/documents/{document_id}/authorize", response_model=NewsletterDocumentRead)
def authorize_newsletter_document(
    document_id: str,
    payload: NewsletterStatusUpdateRequest,
) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().authorize(document_id=document_id, note=payload.note)
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.post("/newsletter/documents/{document_id}/post-to-x", response_model=NewsletterDocumentRead)
def post_newsletter_document_to_x(
    document_id: str,
    payload: NewsletterPostToXRequest,
) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().post_document_to_x(
            document_id=document_id,
            collection_id=payload.collection_id,
            language=payload.language,
            note=payload.note,
        )
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.post("/newsletter/documents/{document_id}/manual-posted", response_model=NewsletterDocumentRead)
def mark_newsletter_document_manual_posted(
    document_id: str,
    payload: NewsletterStatusUpdateRequest,
) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().mark_manual_posted(document_id=document_id, note=payload.note)
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.post("/newsletter/documents/{document_id}/delete", response_model=NewsletterDocumentRead)
def delete_newsletter_document(
    document_id: str,
    payload: NewsletterStatusUpdateRequest,
) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().mark_deleted(document_id=document_id, note=payload.note)
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.post("/newsletter/documents/{document_id}/rollback", response_model=NewsletterDocumentRead)
def rollback_newsletter_document(
    document_id: str,
    payload: NewsletterRollbackRequest,
) -> NewsletterDocumentRead:
    try:
        doc = get_newsletter_store().rollback_to_version(
            document_id=document_id,
            version_id=payload.version_id,
            note=payload.note,
        )
    except NewsletterDocumentError as exc:
        raise _newsletter_http_error(exc) from exc
    return NewsletterDocumentRead(**doc)


@app.get("/stats")
def stats() -> dict[str, Any]:
    with SessionLocal() as session:
        source_count = session.scalar(select(func.count()).select_from(Source)) or 0
        article_count = session.scalar(select(func.count()).select_from(Article)) or 0
        run_count = session.scalar(select(func.count()).select_from(PipelineRun)) or 0
        duplicate_count = (
            session.scalar(
                select(func.count()).select_from(Article).where(Article.status == ArticleStatus.DUPLICATE)
            )
            or 0
        )

        return {
            "sources": source_count,
            "articles": article_count,
            "runs": run_count,
            "duplicates": duplicate_count,
        }


def _newsletter_http_error(exc: NewsletterDocumentError) -> HTTPException:
    message = str(exc)
    lower = message.lower()
    status_code = 404 if "not found" in lower else 400
    return HTTPException(status_code=status_code, detail=message)



def _aggregate_recovery_metrics(*, summaries: list[dict[str, Any] | None], days: int) -> RecoveryMetricsRead:
    recovered_steps = 0
    failed_steps = 0
    total_retry_attempts = 0
    by_step: dict[str, dict[str, int]] = defaultdict(
        lambda: {"recovered_count": 0, "failed_count": 0, "retry_attempts": 0}
    )

    for summary in summaries:
        if not summary:
            continue

        recovery = (summary or {}).get("recovery") or {}
        total_retry_attempts += int(recovery.get("total_retry_attempts", 0) or 0)
        recovered_steps += int(recovery.get("recovered_steps", 0) or 0)
        failed_steps += int(recovery.get("failed_steps", 0) or 0)

        events = recovery.get("events") or []
        if not isinstance(events, list):
            continue
        for event in events:
            if not isinstance(event, dict):
                continue
            step = str(event.get("step") or "unknown")
            attempts = int(event.get("attempts", 1) or 1)
            retry_attempts = max(0, attempts - 1)
            status = str(event.get("status") or "").lower()

            by_step[step]["retry_attempts"] += retry_attempts
            if status == "recovered":
                by_step[step]["recovered_count"] += 1
            elif status == "failed":
                by_step[step]["failed_count"] += 1

    return RecoveryMetricsRead(
        days=days,
        recovered_steps=recovered_steps,
        failed_steps=failed_steps,
        total_retry_attempts=total_retry_attempts,
        by_step=[
            RecoveryStepMetricsRead(
                step=step,
                recovered_count=counts["recovered_count"],
                failed_count=counts["failed_count"],
                retry_attempts=counts["retry_attempts"],
            )
            for step, counts in sorted(
                by_step.items(),
                key=lambda item: (item[1]["recovered_count"] + item[1]["failed_count"], item[0]),
                reverse=True,
            )
        ],
    )


def _build_post_response(session, post: DailyPost) -> DailyPostRead:
    items = session.scalars(
        select(DailyPostItem).where(DailyPostItem.post_id == post.id).order_by(DailyPostItem.position.asc())
    ).all()
    return DailyPostRead(
        id=post.id,
        post_date=post.post_date,
        headline=post.headline,
        content_markdown=post.content_markdown,
        content_text=post.content_text,
        generated_by=post.generated_by,
        metadata_json=post.metadata_json,
        created_at=post.created_at,
        items=[
            DailyPostItemRead(article_id=item.article_id, position=item.position, rationale=item.rationale)
            for item in items
        ],
    )


def _article_filtered_stmt(
    *,
    topic: str | None,
    status: str | None,
    search: str | None,
    source_id: int | None,
):
    stmt = select(Article)

    if topic:
        try:
            stmt = stmt.where(Article.topic == Topic(topic))
        except ValueError:
            raise HTTPException(status_code=400, detail=f"Invalid topic: {topic}") from None
    if status:
        try:
            stmt = stmt.where(Article.status == ArticleStatus(status))
        except ValueError:
            raise HTTPException(status_code=400, detail=f"Invalid status: {status}") from None
    if source_id:
        stmt = stmt.where(Article.source_id == source_id)
    if search:
        like = f"%{search}%"
        stmt = stmt.where((Article.title.ilike(like)) | (Article.url.ilike(like)))
    return stmt
