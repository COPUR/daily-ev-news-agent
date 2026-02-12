from __future__ import annotations

from datetime import date

import pytest

from app.services.newsletter_documents import NewsletterDocumentError, NewsletterDocumentStore
from app.services.x_publisher import XPublishResult


def test_newsletter_document_status_workflow(tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-1",
        post_date=date(2026, 2, 11),
        daily_post_id=101,
        output_language="en",
        headline="Daily EV Briefing",
        content_markdown="# Daily EV Briefing",
        content_text="Daily EV Briefing",
        selected_news=[
            {
                "article_id": 1,
                "title": "Battery update",
                "url": "https://example.com/a",
                "summary": "New line commissioned",
                "topic": "Battery",
                "language": "en",
                "published_at": "2026-02-11T00:00:00Z",
            }
        ],
    )

    assert doc["status"] == "draft"
    assert len(doc["newsletter"]["news_collections"]) == 1

    collection_id = doc["newsletter"]["news_collections"][0]["collection_id"]
    saved = store.save_draft(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        headline="Edited Headline",
        content_markdown="# Edited Headline",
        content_text="Edited text",
        tone="analytical",
        context_level="standard",
        note="save for later",
    )
    assert saved["status"] == "draft"

    authorized = store.authorize(document_id=doc["id"], note="accepted by user")
    assert authorized["status"] == "authorized"

    manual = store.mark_manual_posted(document_id=doc["id"], note="posted outside app")
    assert manual["status"] == "manual_posted"

    deleted = store.mark_deleted(document_id=doc["id"], note="remove old draft")
    assert deleted["status"] == "deleted"
    assert deleted["newsletter"]["news_collections"] == []


def test_newsletter_post_to_x_requires_authorized(tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-2",
        post_date=date(2026, 2, 11),
        daily_post_id=102,
        output_language="tr",
        headline="Gunluk EV Ozeti",
        content_markdown="# Gunluk EV Ozeti",
        content_text="Gunluk EV Ozeti",
        selected_news=[],
    )
    collection_id = doc["newsletter"]["news_collections"][0]["collection_id"]

    with pytest.raises(NewsletterDocumentError):
        store.post_document_to_x(
            document_id=doc["id"],
            collection_id=collection_id,
            language="tr",
            note=None,
        )


def test_newsletter_post_to_x_sets_posted_status(monkeypatch, tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-3",
        post_date=date(2026, 2, 11),
        daily_post_id=103,
        output_language="en",
        headline="Daily EV Briefing",
        content_markdown="# Daily EV Briefing",
        content_text="Daily EV Briefing text",
        selected_news=[],
    )
    collection_id = doc["newsletter"]["news_collections"][0]["collection_id"]
    store.authorize(document_id=doc["id"], note=None)

    monkeypatch.setattr(
        "app.services.newsletter_documents.post_to_x",
        lambda text: XPublishResult(
            tweet_id="tweet-123",
            url="https://x.com/test/status/tweet-123",
            posted_at="2026-02-11T00:00:00Z",
        ),
    )

    posted = store.post_document_to_x(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        note="autopost",
    )
    assert posted["status"] == "posted"
    assert posted["x_publish"]["posted"] is True
    assert posted["x_publish"]["tweet_id"] == "tweet-123"
    assert posted["x_publish"]["dedupe_key"]
    assert posted["x_publish"]["correlation_id"]


def test_newsletter_post_to_x_is_idempotent_after_posted(monkeypatch, tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-4",
        post_date=date(2026, 2, 11),
        daily_post_id=104,
        output_language="en",
        headline="Daily EV Briefing",
        content_markdown="# Daily EV Briefing",
        content_text="Daily EV Briefing text",
        selected_news=[],
    )
    collection_id = doc["newsletter"]["news_collections"][0]["collection_id"]
    store.authorize(document_id=doc["id"], note=None)

    calls = {"count": 0}

    def _fake_post(text):
        calls["count"] += 1
        return XPublishResult(
            tweet_id="tweet-999",
            url="https://x.com/test/status/tweet-999",
            posted_at="2026-02-11T00:00:00Z",
        )

    monkeypatch.setattr("app.services.newsletter_documents.post_to_x", _fake_post)

    first = store.post_document_to_x(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        note=None,
    )
    second = store.post_document_to_x(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        note=None,
    )
    assert first["status"] == "posted"
    assert second["status"] == "posted"
    assert calls["count"] == 1


def test_authorize_invalid_from_deleted(tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-5",
        post_date=date(2026, 2, 11),
        daily_post_id=105,
        output_language="en",
        headline="Daily EV Briefing",
        content_markdown="# Daily EV Briefing",
        content_text="Daily EV Briefing text",
        selected_news=[],
    )
    store.mark_deleted(document_id=doc["id"], note=None)

    with pytest.raises(NewsletterDocumentError):
        store.authorize(document_id=doc["id"], note=None)


def test_newsletter_versions_and_rollback(tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-6",
        post_date=date(2026, 2, 11),
        daily_post_id=106,
        output_language="en",
        headline="Version A",
        content_markdown="# Version A",
        content_text="Version A",
        selected_news=[],
    )
    collection_id = doc["newsletter"]["news_collections"][0]["collection_id"]

    store.save_draft(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        headline="Version B",
        content_markdown="# Version B",
        content_text="Version B",
        tone="analytical",
        context_level="standard",
        note=None,
    )
    store.save_draft(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        headline="Version C",
        content_markdown="# Version C",
        content_text="Version C",
        tone="technical",
        context_level="deep",
        note=None,
    )

    versions, total = store.list_versions(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        limit=20,
        offset=0,
    )
    assert total >= 3
    target = next((row for row in versions if row["headline"] == "Version B"), None)
    assert target is not None

    rolled = store.rollback_to_version(
        document_id=doc["id"],
        version_id=target["version_id"],
        note="rollback test",
    )
    collection = rolled["newsletter"]["news_collections"][0]
    variant = next(v for v in collection["language_variants"] if v["language"] == "en")
    assert rolled["status"] == "draft"
    assert variant["headline"] == "Version B"
    assert "rollback" in [event["action"] for event in rolled["audit"]]


def test_rollback_rejected_for_posted_document(monkeypatch, tmp_path):
    store = NewsletterDocumentStore(file_path=(tmp_path / "newsletter_docs.json").as_posix())
    doc = store.upsert_pipeline_draft(
        run_id="run-7",
        post_date=date(2026, 2, 11),
        daily_post_id=107,
        output_language="en",
        headline="Daily EV Briefing",
        content_markdown="# Daily EV Briefing",
        content_text="Daily EV Briefing text",
        selected_news=[],
    )
    collection_id = doc["newsletter"]["news_collections"][0]["collection_id"]
    store.authorize(document_id=doc["id"], note=None)

    monkeypatch.setattr(
        "app.services.newsletter_documents.post_to_x",
        lambda text: XPublishResult(
            tweet_id="tweet-500",
            url="https://x.com/test/status/tweet-500",
            posted_at="2026-02-11T00:00:00Z",
        ),
    )
    posted = store.post_document_to_x(
        document_id=doc["id"],
        collection_id=collection_id,
        language="en",
        note=None,
    )
    assert posted["status"] == "posted"
    latest_versions, _ = store.list_versions(document_id=doc["id"], limit=1, offset=0)
    assert latest_versions

    with pytest.raises(NewsletterDocumentError):
        store.rollback_to_version(
            document_id=doc["id"],
            version_id=latest_versions[0]["version_id"],
            note=None,
        )
