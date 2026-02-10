from __future__ import annotations

from datetime import date, datetime, timezone
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Date,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.enums import ArticleStatus, RunStatus, RunTrigger, SourceType, Topic
from app.db.base import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Source(Base):
    __tablename__ = "sources"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    source_type: Mapped[SourceType] = mapped_column(Enum(SourceType), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False, unique=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False, index=True)
    polling_minutes: Mapped[int] = mapped_column(Integer, default=1440, nullable=False)
    tags_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    config_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    auth_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    last_fetched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, nullable=False)

    raw_items: Mapped[list[RawItem]] = relationship(back_populates="source", cascade="all, delete-orphan")
    articles: Mapped[list[Article]] = relationship(back_populates="source", cascade="all, delete-orphan")


class RawItem(Base):
    __tablename__ = "raw_items"
    __table_args__ = (
        Index("ix_raw_items_source_published", "source_id", "published_at"),
        Index("ix_raw_items_normalized_url", "normalized_url"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    source_id: Mapped[int] = mapped_column(ForeignKey("sources.id", ondelete="CASCADE"), nullable=False)
    run_id: Mapped[str] = mapped_column(String(36), nullable=False, index=True)
    external_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    normalized_url: Mapped[str] = mapped_column(Text, nullable=False)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    author: Mapped[str | None] = mapped_column(String(255), nullable=True)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    raw_payload: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False, index=True)

    source: Mapped[Source] = relationship(back_populates="raw_items")
    article: Mapped[Article | None] = relationship(back_populates="raw_item", uselist=False)


class DedupCluster(Base):
    __tablename__ = "dedup_clusters"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    primary_article_id: Mapped[int | None] = mapped_column(ForeignKey("articles.id", ondelete="SET NULL"), nullable=True, index=True)
    method_summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    primary_article: Mapped[Article | None] = relationship(foreign_keys=[primary_article_id], post_update=True)
    articles: Mapped[list[Article]] = relationship(back_populates="cluster", foreign_keys="Article.cluster_id")


class Article(Base):
    __tablename__ = "articles"
    __table_args__ = (
        Index("ix_articles_published_topic", "published_at", "topic"),
        Index("ix_articles_status", "status"),
        Index("ix_articles_normalized_url", "normalized_url"),
        Index("ix_articles_source", "source_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    source_id: Mapped[int] = mapped_column(ForeignKey("sources.id", ondelete="CASCADE"), nullable=False)
    raw_item_id: Mapped[int | None] = mapped_column(ForeignKey("raw_items.id", ondelete="SET NULL"), nullable=True)

    title: Mapped[str] = mapped_column(Text, nullable=False)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    normalized_url: Mapped[str] = mapped_column(Text, nullable=False)
    canonical_domain: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)

    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    author: Mapped[str | None] = mapped_column(String(255), nullable=True)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    full_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    language: Mapped[str] = mapped_column(String(16), default="en", nullable=False)

    tags_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    entities_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    topic: Mapped[Topic] = mapped_column(Enum(Topic), default=Topic.OTHER, nullable=False, index=True)
    sentiment: Mapped[float | None] = mapped_column(Float, nullable=True)

    simhash_value: Mapped[str | None] = mapped_column(String(32), nullable=True)
    content_fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    embedding: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)

    status: Mapped[ArticleStatus] = mapped_column(Enum(ArticleStatus), default=ArticleStatus.NEW, nullable=False)
    cluster_id: Mapped[int | None] = mapped_column(ForeignKey("dedup_clusters.id", ondelete="SET NULL"), nullable=True, index=True)
    relevance_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    extracted_facts_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, nullable=False)

    source: Mapped[Source] = relationship(back_populates="articles")
    raw_item: Mapped[RawItem | None] = relationship(back_populates="article")
    cluster: Mapped[DedupCluster | None] = relationship(back_populates="articles", foreign_keys=[cluster_id])
    related_links: Mapped[list[RelatedLink]] = relationship(back_populates="article", cascade="all, delete-orphan")
    daily_posts: Mapped[list[DailyPostItem]] = relationship(back_populates="article", cascade="all, delete-orphan")


class RelatedLink(Base):
    __tablename__ = "related_links"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    article_id: Mapped[int] = mapped_column(ForeignKey("articles.id", ondelete="CASCADE"), nullable=False, index=True)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    title: Mapped[str | None] = mapped_column(Text, nullable=True)
    snippet: Mapped[str | None] = mapped_column(Text, nullable=True)
    source_engine: Mapped[str] = mapped_column(String(64), nullable=False, default="serper")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    article: Mapped[Article] = relationship(back_populates="related_links")


class DailyPost(Base):
    __tablename__ = "daily_posts"
    __table_args__ = (UniqueConstraint("post_date", name="uq_daily_posts_post_date"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    headline: Mapped[str] = mapped_column(Text, nullable=False)
    content_markdown: Mapped[str] = mapped_column(Text, nullable=False)
    content_text: Mapped[str] = mapped_column(Text, nullable=False)
    generated_by: Mapped[str] = mapped_column(String(64), nullable=False)
    metadata_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    items: Mapped[list[DailyPostItem]] = relationship(back_populates="post", cascade="all, delete-orphan")


class DailyPostItem(Base):
    __tablename__ = "daily_post_items"
    __table_args__ = (UniqueConstraint("post_id", "article_id", name="uq_daily_post_item"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("daily_posts.id", ondelete="CASCADE"), nullable=False, index=True)
    article_id: Mapped[int] = mapped_column(ForeignKey("articles.id", ondelete="CASCADE"), nullable=False, index=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    rationale: Mapped[str | None] = mapped_column(Text, nullable=True)

    post: Mapped[DailyPost] = relationship(back_populates="items")
    article: Mapped[Article] = relationship(back_populates="daily_posts")


class PipelineRun(Base):
    __tablename__ = "pipeline_runs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    trigger: Mapped[RunTrigger] = mapped_column(Enum(RunTrigger), nullable=False)
    status: Mapped[RunStatus] = mapped_column(Enum(RunStatus), nullable=False, index=True)

    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)

    items_ingested: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    items_normalized: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    duplicates_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    errors_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    selected_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    summary_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)

    logs: Mapped[list[PipelineLog]] = relationship(back_populates="run", cascade="all, delete-orphan")


class PipelineLog(Base):
    __tablename__ = "pipeline_logs"
    __table_args__ = (
        Index("ix_pipeline_logs_run_ts", "run_id", "ts"),
        Index("ix_pipeline_logs_level", "level"),
        Index("ix_pipeline_logs_step", "step"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("pipeline_runs.id", ondelete="CASCADE"), nullable=False)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    level: Mapped[str] = mapped_column(String(16), nullable=False)
    step: Mapped[str] = mapped_column(String(64), nullable=False)
    source_id: Mapped[int | None] = mapped_column(ForeignKey("sources.id", ondelete="SET NULL"), nullable=True)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    payload_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)

    run: Mapped[PipelineRun] = relationship(back_populates="logs")
