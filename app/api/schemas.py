from __future__ import annotations

from datetime import date, datetime
from typing import Any

from pydantic import BaseModel, Field

from app.core.enums import ArticleStatus, NewsletterStatus, RunStatus, RunTrigger, SourceType, Topic


class SourceBase(BaseModel):
    source_type: SourceType
    name: str = Field(min_length=2, max_length=255)
    enabled: bool = True
    polling_minutes: int = Field(default=1440, ge=5)
    tags_json: list[str] = Field(default_factory=list)
    config_json: dict[str, Any] = Field(default_factory=dict)
    auth_json: dict[str, Any] | None = None


class SourceCreate(SourceBase):
    pass


class SourceUpdate(BaseModel):
    source_type: SourceType | None = None
    name: str | None = None
    enabled: bool | None = None
    polling_minutes: int | None = Field(default=None, ge=5)
    tags_json: list[str] | None = None
    config_json: dict[str, Any] | None = None
    auth_json: dict[str, Any] | None = None


class SourceRead(SourceBase):
    id: int
    last_fetched_at: datetime | None = None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class ArticleRead(BaseModel):
    id: int
    source_id: int
    raw_item_id: int | None
    title: str
    url: str
    normalized_url: str
    canonical_domain: str | None
    published_at: datetime | None
    author: str | None
    summary: str | None
    language: str
    topic: Topic
    status: ArticleStatus
    cluster_id: int | None
    relevance_score: float | None
    extracted_facts_json: dict[str, Any] | None
    created_at: datetime

    class Config:
        from_attributes = True


class PaginatedArticleRead(BaseModel):
    items: list[ArticleRead]
    total: int
    limit: int
    offset: int
    has_more: bool


class ArticleStatusUpdate(BaseModel):
    status: ArticleStatus


class ClusterRead(BaseModel):
    cluster_id: int
    primary_article_id: int | None
    article_ids: list[int]


class PipelineRunRead(BaseModel):
    id: str
    trigger: RunTrigger
    status: RunStatus
    started_at: datetime
    finished_at: datetime | None
    duration_ms: int | None
    items_ingested: int
    items_normalized: int
    duplicates_count: int
    errors_count: int
    selected_count: int
    summary_json: dict[str, Any] | None

    class Config:
        from_attributes = True


class PaginatedPipelineRunRead(BaseModel):
    items: list[PipelineRunRead]
    total: int
    limit: int
    offset: int
    has_more: bool


class PipelineRunRequest(BaseModel):
    force_post: bool = False
    output_language: str | None = Field(default=None, pattern="^(en|tr)$")


class PipelineRunResponse(BaseModel):
    run_id: str
    status: str
    items_ingested: int
    items_normalized: int
    duplicates_count: int
    selected_count: int
    errors_count: int
    generated_post_id: int | None


class PipelineLogRead(BaseModel):
    id: int
    run_id: str
    ts: datetime
    level: str
    step: str
    source_id: int | None
    message: str
    payload_json: dict[str, Any] | None
    duration_ms: int | None

    class Config:
        from_attributes = True


class PaginatedPipelineLogRead(BaseModel):
    items: list[PipelineLogRead]
    total: int
    limit: int
    offset: int
    has_more: bool


class DailyPostItemRead(BaseModel):
    article_id: int
    position: int
    rationale: str | None


class DailyPostRead(BaseModel):
    id: int
    post_date: date
    headline: str
    content_markdown: str
    content_text: str
    generated_by: str
    metadata_json: dict[str, Any] | None
    created_at: datetime
    items: list[DailyPostItemRead] = Field(default_factory=list)


class HealthRead(BaseModel):
    status: str
    app: str
    utc_time: datetime


class SourceHealthRead(BaseModel):
    source_id: int
    source_name: str
    enabled: bool
    last_fetched_at: datetime | None
    polling_minutes: int
    success_count: int
    skipped_count: int
    warning_count: int
    error_count: int
    success_rate: float | None
    last_error: str | None


class ConfigParamRead(BaseModel):
    key: str
    value: str
    value_type: str
    description: str
    choices: list[str] | None = None


class ConfigParamUpdate(BaseModel):
    value: str


class SecretRead(BaseModel):
    key: str
    configured: bool
    masked_preview: str | None = None


class SecretUpdate(BaseModel):
    value: str = Field(min_length=1)


class MetricsPoint(BaseModel):
    label: str
    value: int


class RunMetricsPoint(BaseModel):
    label: str
    success: int
    failed: int


class SystemMetricsRead(BaseModel):
    days: int
    articles_by_day: list[MetricsPoint]
    runs_by_day: list[RunMetricsPoint]
    topic_distribution: list[MetricsPoint]
    status_distribution: list[MetricsPoint]
    log_level_distribution: list[MetricsPoint]


class RecoveryStepMetricsRead(BaseModel):
    step: str
    recovered_count: int
    failed_count: int
    retry_attempts: int


class RecoveryMetricsRead(BaseModel):
    days: int
    recovered_steps: int
    failed_steps: int
    total_retry_attempts: int
    by_step: list[RecoveryStepMetricsRead]


class NewsletterNewsItemRead(BaseModel):
    article_id: int
    title: str
    url: str
    summary: str
    topic: str
    language: str
    published_at: str | None = None


class NewsletterLanguageVariantRead(BaseModel):
    language: str
    headline: str
    content_markdown: str
    content_text: str
    tone: str
    context_level: str
    updated_at: str


class NewsletterCollectionRead(BaseModel):
    collection_id: str
    news: list[NewsletterNewsItemRead]
    language_variants: list[NewsletterLanguageVariantRead]


class NewsletterXPublishRead(BaseModel):
    posted: bool
    tweet_id: str | None = None
    url: str | None = None
    posted_at: str | None = None
    dedupe_key: str | None = None
    correlation_id: str | None = None


class NewsletterAuditEventRead(BaseModel):
    at: str
    action: str
    actor: str
    note: str | None = None


class NewsletterDocumentRead(BaseModel):
    id: str
    post_date: str
    daily_post_id: int
    pipeline_run_id: str
    status: NewsletterStatus
    created_at: str
    updated_at: str
    newsletter: dict[str, Any]
    x_publish: NewsletterXPublishRead
    audit: list[NewsletterAuditEventRead] = Field(default_factory=list)


class PaginatedNewsletterDocumentRead(BaseModel):
    items: list[NewsletterDocumentRead]
    total: int
    limit: int
    offset: int
    has_more: bool


class NewsletterVersionRead(BaseModel):
    version_id: str
    at: str
    collection_id: str
    language: str
    headline: str
    content_markdown: str
    content_text: str
    tone: str
    context_level: str
    action: str
    actor: str
    note: str | None = None


class PaginatedNewsletterVersionRead(BaseModel):
    items: list[NewsletterVersionRead]
    total: int
    limit: int
    offset: int
    has_more: bool


class NewsletterSaveDraftRequest(BaseModel):
    collection_id: str
    language: str = Field(pattern="^(en|tr)$")
    headline: str
    content_markdown: str
    content_text: str
    tone: str = "neutral"
    context_level: str = "standard"
    note: str | None = None


class NewsletterRefineRequest(BaseModel):
    collection_id: str
    source_language: str = Field(pattern="^(en|tr)$")
    target_language: str = Field(pattern="^(en|tr)$")
    tone: str = "neutral"
    context_level: str = "standard"
    user_instruction: str | None = None


class NewsletterStatusUpdateRequest(BaseModel):
    note: str | None = None


class NewsletterPostToXRequest(BaseModel):
    collection_id: str
    language: str = Field(pattern="^(en|tr)$")
    note: str | None = None


class NewsletterRollbackRequest(BaseModel):
    version_id: str
    note: str | None = None
