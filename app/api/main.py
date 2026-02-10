from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import func, select

from app.api.schemas import (
    ArticleRead,
    ArticleStatusUpdate,
    ClusterRead,
    DailyPostItemRead,
    DailyPostRead,
    HealthRead,
    PipelineLogRead,
    PipelineRunRead,
    PipelineRunRequest,
    PipelineRunResponse,
    SourceCreate,
    SourceRead,
    SourceUpdate,
)
from app.core.enums import ArticleStatus, Topic
from app.core.config import get_settings
from app.core.logging import configure_logging
from app.db.init_db import init_db
from app.db.models import Article, DailyPost, DailyPostItem, DedupCluster, PipelineLog, PipelineRun, Source
from app.db.session import SessionLocal
from app.services.pipeline import get_pipeline_service
from app.services.scheduler import start_scheduler, stop_scheduler

settings = get_settings()
configure_logging(settings.log_level)


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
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
    return HealthRead(status="ok", app=settings.app_name, utc_time=datetime.now(timezone.utc))


@app.get("/sources", response_model=list[SourceRead])
def list_sources() -> list[SourceRead]:
    with SessionLocal() as session:
        rows = session.scalars(select(Source).order_by(Source.id.asc())).all()
        return [SourceRead.model_validate(row) for row in rows]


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
        stmt = select(Article).order_by(Article.created_at.desc()).limit(limit)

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

        rows = session.scalars(stmt).all()
        return [ArticleRead.model_validate(row) for row in rows]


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


@app.get("/pipeline/runs", response_model=list[PipelineRunRead])
def list_pipeline_runs(limit: int = Query(default=100, ge=1, le=500)) -> list[PipelineRunRead]:
    with SessionLocal() as session:
        rows = session.scalars(select(PipelineRun).order_by(PipelineRun.started_at.desc()).limit(limit)).all()
        return [PipelineRunRead.model_validate(row) for row in rows]


@app.get("/pipeline/runs/{run_id}/logs", response_model=list[PipelineLogRead])
def list_pipeline_logs(run_id: str) -> list[PipelineLogRead]:
    with SessionLocal() as session:
        rows = session.scalars(select(PipelineLog).where(PipelineLog.run_id == run_id).order_by(PipelineLog.ts.asc())).all()
        return [PipelineLogRead.model_validate(row) for row in rows]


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
