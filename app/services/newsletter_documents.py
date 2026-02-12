from __future__ import annotations

import hashlib
import json
import threading
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import requests

from app.core.config import get_settings
from app.core.enums import NewsletterStatus
from app.services.x_publisher import XPublishError, XPublishResult, build_x_post_text, post_to_x

settings = get_settings()

SUPPORTED_EDITOR_LANGUAGES = {"en", "tr"}


class NewsletterDocumentError(RuntimeError):
    pass


class NewsletterDocumentStore:
    def __init__(self, *, file_path: str | None = None) -> None:
        self.file_path = Path(file_path or settings.newsletter_nosql_path).resolve()
        self._lock = threading.RLock()

    def _ensure_file(self) -> None:
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        if not self.file_path.exists():
            payload = {"documents": []}
            self.file_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    def _read_payload(self) -> dict[str, Any]:
        self._ensure_file()
        try:
            payload = json.loads(self.file_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise NewsletterDocumentError(f"Failed to read newsletter store: {exc}") from exc

        docs = payload.get("documents")
        if not isinstance(docs, list):
            payload["documents"] = []
        return payload

    def _write_payload(self, payload: dict[str, Any]) -> None:
        self._ensure_file()
        try:
            self.file_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception as exc:
            raise NewsletterDocumentError(f"Failed to write newsletter store: {exc}") from exc

    @staticmethod
    def _now_iso() -> str:
        return datetime.now(timezone.utc).isoformat()

    @staticmethod
    def _audit_event(*, action: str, actor: str = "system", note: str | None = None) -> dict[str, Any]:
        return {
            "at": datetime.now(timezone.utc).isoformat(),
            "action": action,
            "actor": actor,
            "note": note,
        }

    @staticmethod
    def _ensure_status(value: str) -> NewsletterStatus:
        try:
            return NewsletterStatus(value)
        except Exception as exc:
            raise NewsletterDocumentError(f"Invalid newsletter status: {value}") from exc

    @staticmethod
    def _document_status(doc: dict[str, Any]) -> NewsletterStatus:
        return NewsletterDocumentStore._ensure_status(str(doc.get("status") or NewsletterStatus.DRAFT.value))

    @staticmethod
    def _assert_status(
        *,
        current: NewsletterStatus,
        allowed: set[NewsletterStatus],
        action: str,
    ) -> None:
        if current not in allowed:
            allowed_str = ", ".join(sorted(item.value for item in allowed))
            raise NewsletterDocumentError(
                f"Invalid transition for {action}: current={current.value}, allowed={allowed_str}"
            )

    @staticmethod
    def _coerce_language(value: str | None) -> str:
        language = (value or "").strip().lower()
        if not language:
            return "en"
        return language

    @staticmethod
    def _normalize_news_item(news: dict[str, Any]) -> dict[str, Any]:
        return {
            "article_id": int(news.get("article_id", 0) or 0),
            "title": str(news.get("title") or ""),
            "url": str(news.get("url") or ""),
            "summary": str(news.get("summary") or ""),
            "topic": str(news.get("topic") or "Other"),
            "language": str(news.get("language") or "unknown"),
            "published_at": news.get("published_at"),
        }

    def _find_document(self, docs: list[dict[str, Any]], document_id: str) -> dict[str, Any] | None:
        for doc in docs:
            if doc.get("id") == document_id:
                return doc
        return None

    @staticmethod
    def _find_collection(doc: dict[str, Any], collection_id: str) -> dict[str, Any] | None:
        collections = (
            doc.get("newsletter", {})
            .get("news_collections", [])
        )
        for collection in collections:
            if collection.get("collection_id") == collection_id:
                return collection
        return None

    @staticmethod
    def _find_variant(collection: dict[str, Any], language: str) -> dict[str, Any] | None:
        variants = collection.get("language_variants") or []
        for variant in variants:
            if (variant.get("language") or "").lower() == language:
                return variant
        return None

    @staticmethod
    def _ensure_variant(collection: dict[str, Any], language: str) -> dict[str, Any]:
        variants = collection.setdefault("language_variants", [])
        variant = NewsletterDocumentStore._find_variant(collection, language)
        if variant is None:
            variant = {
                "language": language,
                "headline": "",
                "content_markdown": "",
                "content_text": "",
                "tone": "neutral",
                "context_level": "standard",
                "updated_at": NewsletterDocumentStore._now_iso(),
            }
            variants.append(variant)
        return variant

    @staticmethod
    def _ensure_versions(doc: dict[str, Any]) -> list[dict[str, Any]]:
        versions = doc.setdefault("versions", [])
        if not isinstance(versions, list):
            doc["versions"] = []
            versions = doc["versions"]
        return versions

    @staticmethod
    def _append_version(
        doc: dict[str, Any],
        *,
        collection_id: str,
        language: str,
        variant: dict[str, Any],
        action: str,
        actor: str,
        note: str | None = None,
    ) -> dict[str, Any]:
        entry = {
            "version_id": str(uuid.uuid4()),
            "at": NewsletterDocumentStore._now_iso(),
            "collection_id": collection_id,
            "language": language,
            "headline": str(variant.get("headline") or ""),
            "content_markdown": str(variant.get("content_markdown") or ""),
            "content_text": str(variant.get("content_text") or ""),
            "tone": str(variant.get("tone") or "neutral"),
            "context_level": str(variant.get("context_level") or "standard"),
            "action": action,
            "actor": actor,
            "note": note,
        }
        versions = NewsletterDocumentStore._ensure_versions(doc)
        versions.append(entry)
        # Keep bounded history for local store safety.
        if len(versions) > 500:
            del versions[:-500]
        return entry

    @staticmethod
    def _find_version(doc: dict[str, Any], version_id: str) -> dict[str, Any] | None:
        versions = doc.get("versions") or []
        for version in versions:
            if version.get("version_id") == version_id:
                return version
        return None

    @staticmethod
    def _publish_dedupe_key(
        *,
        document_id: str,
        collection_id: str,
        language: str,
        post_text: str,
    ) -> str:
        canonical = "|".join(
            [
                document_id.strip(),
                collection_id.strip(),
                language.strip().lower(),
                post_text.strip(),
            ]
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def list_documents(
        self,
        *,
        status: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            if status:
                filtered = [doc for doc in docs if doc.get("status") == status]
            else:
                filtered = list(docs)
            filtered.sort(key=lambda item: item.get("updated_at") or "", reverse=True)
            total = len(filtered)
            start = max(0, offset)
            end = start + max(1, min(limit, 500))
            return filtered[start:end], total

    def latest_document(self) -> dict[str, Any] | None:
        rows, _ = self.list_documents(limit=1, offset=0)
        return rows[0] if rows else None

    def get_document(self, document_id: str) -> dict[str, Any] | None:
        with self._lock:
            payload = self._read_payload()
            return self._find_document(payload.get("documents", []), document_id)

    def upsert_pipeline_draft(
        self,
        *,
        run_id: str,
        post_date: date,
        daily_post_id: int,
        output_language: str,
        headline: str,
        content_markdown: str,
        content_text: str,
        selected_news: list[dict[str, Any]],
    ) -> dict[str, Any]:
        language = self._coerce_language(output_language)
        if language not in SUPPORTED_EDITOR_LANGUAGES:
            language = "en"

        normalized_news = [self._normalize_news_item(item) for item in selected_news]
        post_date_str = post_date.isoformat()
        now_iso = self._now_iso()
        collection_id = f"collection-{post_date_str}"

        with self._lock:
            payload = self._read_payload()
            docs = payload.setdefault("documents", [])

            doc = None
            for existing in docs:
                if (
                    existing.get("daily_post_id") == daily_post_id
                    or existing.get("post_date") == post_date_str
                ):
                    doc = existing
                    break

            if doc is None:
                doc = {
                    "id": str(uuid.uuid4()),
                    "post_date": post_date_str,
                    "daily_post_id": daily_post_id,
                    "pipeline_run_id": run_id,
                    "status": NewsletterStatus.DRAFT.value,
                    "created_at": now_iso,
                    "updated_at": now_iso,
                    "newsletter": {
                        "newsletter_id": f"newsletter-{post_date_str}",
                        "news_collections": [],
                    },
                    "x_publish": {
                        "posted": False,
                        "tweet_id": None,
                        "url": None,
                        "posted_at": None,
                    },
                    "versions": [],
                    "audit": [],
                }
                docs.append(doc)

            collections = doc.setdefault("newsletter", {}).setdefault("news_collections", [])
            collection = self._find_collection(doc, collection_id)
            if collection is None:
                collection = {
                    "collection_id": collection_id,
                    "news": [],
                    "language_variants": [],
                }
                collections.append(collection)

            collection["news"] = normalized_news
            variant = self._ensure_variant(collection, language)
            variant.update(
                {
                    "language": language,
                    "headline": headline,
                    "content_markdown": content_markdown,
                    "content_text": content_text,
                    "tone": variant.get("tone") or "neutral",
                    "context_level": variant.get("context_level") or "standard",
                    "updated_at": now_iso,
                }
            )
            self._append_version(
                doc,
                collection_id=collection_id,
                language=language,
                variant=variant,
                action="pipeline_draft",
                actor="pipeline",
            )

            doc["pipeline_run_id"] = run_id
            doc["status"] = NewsletterStatus.DRAFT.value
            doc["updated_at"] = now_iso
            doc.setdefault("audit", []).append(
                self._audit_event(action="draft_persisted_from_pipeline", actor="pipeline")
            )
            self._write_payload(payload)
            return doc

    def save_draft(
        self,
        *,
        document_id: str,
        collection_id: str,
        language: str,
        headline: str,
        content_markdown: str,
        content_text: str,
        tone: str,
        context_level: str,
        note: str | None,
    ) -> dict[str, Any]:
        lang = self._coerce_language(language)
        if lang not in SUPPORTED_EDITOR_LANGUAGES:
            raise NewsletterDocumentError("Editor currently supports only en and tr")

        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")
            current_status = self._document_status(doc)
            if current_status in {NewsletterStatus.DELETED, NewsletterStatus.POSTED}:
                raise NewsletterDocumentError(
                    f"Newsletter document in status '{current_status.value}' cannot be edited"
                )

            collection = self._find_collection(doc, collection_id)
            if collection is None:
                raise NewsletterDocumentError(f"Collection not found: {collection_id}")

            variant = self._ensure_variant(collection, lang)
            now_iso = self._now_iso()
            variant.update(
                {
                    "language": lang,
                    "headline": headline.strip(),
                    "content_markdown": content_markdown.strip(),
                    "content_text": content_text.strip(),
                    "tone": (tone or "neutral").strip().lower(),
                    "context_level": (context_level or "standard").strip().lower(),
                    "updated_at": now_iso,
                }
            )
            self._append_version(
                doc,
                collection_id=collection_id,
                language=lang,
                variant=variant,
                action="save_draft",
                actor="user",
                note=note,
            )

            doc["status"] = NewsletterStatus.DRAFT.value
            doc["updated_at"] = now_iso
            doc.setdefault("audit", []).append(
                self._audit_event(action="draft_saved", actor="user", note=note)
            )
            self._write_payload(payload)
            return doc

    def refine_with_chatbot(
        self,
        *,
        document_id: str,
        collection_id: str,
        source_language: str,
        target_language: str,
        tone: str,
        context_level: str,
        user_instruction: str | None,
    ) -> dict[str, Any]:
        src = self._coerce_language(source_language)
        target = self._coerce_language(target_language)
        if src not in SUPPORTED_EDITOR_LANGUAGES or target not in SUPPORTED_EDITOR_LANGUAGES:
            raise NewsletterDocumentError("Chat editor currently supports only en and tr")

        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")
            current_status = self._document_status(doc)
            if current_status in {NewsletterStatus.DELETED, NewsletterStatus.POSTED}:
                raise NewsletterDocumentError(
                    f"Newsletter document in status '{current_status.value}' cannot be refined"
                )

            collection = self._find_collection(doc, collection_id)
            if collection is None:
                raise NewsletterDocumentError(f"Collection not found: {collection_id}")

            source_variant = self._find_variant(collection, src)
            if source_variant is None:
                raise NewsletterDocumentError(f"Source language variant not found: {src}")

            refined = _refine_newsletter_text(
                headline=source_variant.get("headline", ""),
                content_markdown=source_variant.get("content_markdown", ""),
                content_text=source_variant.get("content_text", ""),
                source_language=src,
                target_language=target,
                tone=tone,
                context_level=context_level,
                user_instruction=user_instruction or "",
            )

            target_variant = self._ensure_variant(collection, target)
            now_iso = self._now_iso()
            target_variant.update(
                {
                    "language": target,
                    "headline": refined["headline"],
                    "content_markdown": refined["content_markdown"],
                    "content_text": refined["content_text"],
                    "tone": (tone or "neutral").strip().lower(),
                    "context_level": (context_level or "standard").strip().lower(),
                    "updated_at": now_iso,
                }
            )
            self._append_version(
                doc,
                collection_id=collection_id,
                language=target,
                variant=target_variant,
                action="chat_refine",
                actor="user",
                note=user_instruction,
            )

            doc["status"] = NewsletterStatus.DRAFT.value
            doc["updated_at"] = now_iso
            doc.setdefault("audit", []).append(
                self._audit_event(
                    action="chat_refine",
                    actor="user",
                    note=f"{src}->{target} | tone={tone} | context={context_level}",
                )
            )
            self._write_payload(payload)
            return doc

    def list_versions(
        self,
        *,
        document_id: str,
        collection_id: str | None = None,
        language: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            versions = list(self._ensure_versions(doc))
            if collection_id:
                versions = [item for item in versions if item.get("collection_id") == collection_id]
            if language:
                lang = self._coerce_language(language)
                versions = [item for item in versions if str(item.get("language") or "").lower() == lang]

            versions.sort(key=lambda item: item.get("at") or "", reverse=True)
            total = len(versions)
            start = max(0, offset)
            end = start + max(1, min(limit, 500))
            return versions[start:end], total

    def rollback_to_version(
        self,
        *,
        document_id: str,
        version_id: str,
        note: str | None,
    ) -> dict[str, Any]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            current_status = self._document_status(doc)
            self._assert_status(
                current=current_status,
                allowed={NewsletterStatus.DRAFT, NewsletterStatus.AUTHORIZED},
                action="rollback",
            )

            version = self._find_version(doc, version_id)
            if not version:
                raise NewsletterDocumentError(f"Version not found: {version_id}")

            collection_id = str(version.get("collection_id") or "")
            language = self._coerce_language(str(version.get("language") or "en"))
            if not collection_id:
                raise NewsletterDocumentError("Version record missing collection id")

            collection = self._find_collection(doc, collection_id)
            if collection is None:
                raise NewsletterDocumentError(f"Collection not found: {collection_id}")

            variant = self._ensure_variant(collection, language)
            now_iso = self._now_iso()
            variant.update(
                {
                    "language": language,
                    "headline": str(version.get("headline") or ""),
                    "content_markdown": str(version.get("content_markdown") or ""),
                    "content_text": str(version.get("content_text") or ""),
                    "tone": str(version.get("tone") or "neutral"),
                    "context_level": str(version.get("context_level") or "standard"),
                    "updated_at": now_iso,
                }
            )
            self._append_version(
                doc,
                collection_id=collection_id,
                language=language,
                variant=variant,
                action="rollback",
                actor="user",
                note=f"rollback_from={version_id}" if not note else f"{note} | rollback_from={version_id}",
            )

            doc["status"] = NewsletterStatus.DRAFT.value
            doc["updated_at"] = now_iso
            doc.setdefault("audit", []).append(
                self._audit_event(
                    action="rollback",
                    actor="user",
                    note=f"version_id={version_id}" if not note else f"{note} | version_id={version_id}",
                )
            )
            self._write_payload(payload)
            return doc

    def set_status(
        self,
        *,
        document_id: str,
        status: NewsletterStatus,
        note: str | None,
    ) -> dict[str, Any]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            now_iso = self._now_iso()
            doc["status"] = status.value
            doc["updated_at"] = now_iso

            if status == NewsletterStatus.DELETED:
                doc.setdefault("newsletter", {})["news_collections"] = []

            doc.setdefault("audit", []).append(
                self._audit_event(action=f"status:{status.value}", actor="user", note=note)
            )
            self._write_payload(payload)
            return doc

    def authorize(self, *, document_id: str, note: str | None) -> dict[str, Any]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            current_status = self._document_status(doc)
            self._assert_status(
                current=current_status,
                allowed={NewsletterStatus.DRAFT, NewsletterStatus.AUTHORIZED},
                action="authorize",
            )
            if current_status == NewsletterStatus.AUTHORIZED:
                return doc

            now_iso = self._now_iso()
            doc["status"] = NewsletterStatus.AUTHORIZED.value
            doc["updated_at"] = now_iso
            doc.setdefault("audit", []).append(
                self._audit_event(action="status:authorized", actor="user", note=note)
            )
            self._write_payload(payload)
            return doc

    def mark_manual_posted(self, *, document_id: str, note: str | None) -> dict[str, Any]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            current_status = self._document_status(doc)
            self._assert_status(
                current=current_status,
                allowed={NewsletterStatus.DRAFT, NewsletterStatus.AUTHORIZED, NewsletterStatus.MANUAL_POSTED},
                action="manual_posted",
            )
            if current_status == NewsletterStatus.MANUAL_POSTED:
                return doc

            now_iso = self._now_iso()
            doc["status"] = NewsletterStatus.MANUAL_POSTED.value
            doc["updated_at"] = now_iso
            doc.setdefault("audit", []).append(
                self._audit_event(action="status:manual_posted", actor="user", note=note)
            )
            self._write_payload(payload)
            return doc

    def mark_deleted(self, *, document_id: str, note: str | None) -> dict[str, Any]:
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            current_status = self._document_status(doc)
            self._assert_status(
                current=current_status,
                allowed={
                    NewsletterStatus.DRAFT,
                    NewsletterStatus.AUTHORIZED,
                    NewsletterStatus.MANUAL_POSTED,
                    NewsletterStatus.DELETED,
                },
                action="delete",
            )
            if current_status == NewsletterStatus.DELETED:
                return doc

            now_iso = self._now_iso()
            doc["status"] = NewsletterStatus.DELETED.value
            doc["updated_at"] = now_iso
            doc.setdefault("newsletter", {})["news_collections"] = []
            doc.setdefault("audit", []).append(
                self._audit_event(action="status:deleted", actor="user", note=note)
            )
            self._write_payload(payload)
            return doc

    def post_document_to_x(
        self,
        *,
        document_id: str,
        collection_id: str,
        language: str,
        note: str | None,
    ) -> dict[str, Any]:
        lang = self._coerce_language(language)
        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")
            status = self._document_status(doc)
            if status not in {NewsletterStatus.AUTHORIZED, NewsletterStatus.POSTED}:
                raise NewsletterDocumentError("Newsletter must be authorized before posting to X")

            collection = self._find_collection(doc, collection_id)
            if collection is None:
                raise NewsletterDocumentError(f"Collection not found: {collection_id}")
            variant = self._find_variant(collection, lang)
            if variant is None:
                raise NewsletterDocumentError(f"Language variant not found: {lang}")

            post_text = build_x_post_text(
                headline=str(variant.get("headline") or ""),
                content_text=str(variant.get("content_text") or ""),
                language=lang,
            )
            dedupe_key = self._publish_dedupe_key(
                document_id=document_id,
                collection_id=collection_id,
                language=lang,
                post_text=post_text,
            )
            correlation_id = str(uuid.uuid4())
            x_publish_existing = doc.get("x_publish") or {}
            if status == NewsletterStatus.POSTED and x_publish_existing.get("posted"):
                existing_key = str(x_publish_existing.get("dedupe_key") or "").strip()
                if not existing_key or existing_key == dedupe_key:
                    return doc
                raise NewsletterDocumentError(
                    "Newsletter already posted with different content; save/edit as draft and re-authorize before reposting"
                )

        try:
            publish_result: XPublishResult = post_to_x(text=post_text)
        except XPublishError as exc:
            raise NewsletterDocumentError(str(exc)) from exc

        with self._lock:
            payload = self._read_payload()
            docs = payload.get("documents", [])
            doc = self._find_document(docs, document_id)
            if not doc:
                raise NewsletterDocumentError("Newsletter document not found")

            now_iso = self._now_iso()
            doc["status"] = NewsletterStatus.POSTED.value
            doc["updated_at"] = now_iso
            doc["x_publish"] = {
                "posted": True,
                "tweet_id": publish_result.tweet_id,
                "url": publish_result.url,
                "posted_at": publish_result.posted_at,
                "dedupe_key": dedupe_key,
                "correlation_id": correlation_id,
            }
            doc.setdefault("audit", []).append(
                self._audit_event(
                    action="status:posted",
                    actor="system",
                    note=(
                        f"dedupe_key={dedupe_key} correlation_id={correlation_id}"
                        if not note
                        else f"{note} | dedupe_key={dedupe_key} correlation_id={correlation_id}"
                    ),
                )
            )
            self._write_payload(payload)
            return doc


def _safe_json_object(text: str) -> dict[str, Any] | None:
    try:
        return json.loads(text)
    except Exception:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            try:
                return json.loads(text[start : end + 1])
            except Exception:
                return None
        return None


def _refine_with_openai(*, prompt: str) -> dict[str, Any] | None:
    from openai import OpenAI

    if not settings.openai_api_key:
        return None
    client = OpenAI(api_key=settings.openai_api_key)
    response = client.chat.completions.create(
        model=settings.openai_model,
        temperature=0.2,
        messages=[{"role": "user", "content": prompt}],
    )
    content = response.choices[0].message.content or ""
    return _safe_json_object(content)


def _refine_with_ollama(*, prompt: str) -> dict[str, Any] | None:
    response = requests.post(
        f"{settings.ollama_base_url.rstrip('/')}/api/generate",
        json={
            "model": settings.ollama_model,
            "prompt": prompt,
            "stream": False,
            "format": "json",
        },
        timeout=60,
    )
    response.raise_for_status()
    payload = response.json()
    return _safe_json_object(str(payload.get("response", "")))


def _refine_with_huggingface(*, prompt: str) -> dict[str, Any] | None:
    from transformers import AutoModelForCausalLM, AutoTokenizer, pipeline

    tokenizer = AutoTokenizer.from_pretrained(settings.huggingface_model_id)
    model = AutoModelForCausalLM.from_pretrained(settings.huggingface_model_id)
    generator = pipeline("text-generation", model=model, tokenizer=tokenizer)
    result = generator(
        prompt,
        max_new_tokens=settings.huggingface_max_new_tokens,
        do_sample=True,
        temperature=settings.huggingface_temperature,
        return_full_text=False,
    )
    if not result:
        return None
    return _safe_json_object(str(result[0].get("generated_text", "")))


def _fallback_refine(
    *,
    headline: str,
    content_markdown: str,
    content_text: str,
    source_language: str,
    target_language: str,
    tone: str,
    context_level: str,
    user_instruction: str,
) -> dict[str, str]:
    lang_prefix = "Turkish" if target_language == "tr" else "English"
    tone_value = (tone or "neutral").strip().lower()
    context_value = (context_level or "standard").strip().lower()
    instruction = user_instruction.strip()

    updated_headline = headline.strip() or ("Gunluk EV Bulteni" if target_language == "tr" else "Daily EV Briefing")
    if source_language != target_language:
        updated_headline = f"{updated_headline} ({lang_prefix})"
    if instruction:
        updated_headline = f"{updated_headline} | {instruction[:40]}"

    prefix = f"Tone={tone_value}; Context={context_value}"
    updated_markdown = content_markdown.strip()
    updated_text = content_text.strip()
    if not updated_markdown:
        updated_markdown = f"# {updated_headline}\n\n{updated_text}"
    if not updated_text:
        updated_text = updated_markdown

    updated_markdown = f"{updated_markdown}\n\n> {prefix}"
    updated_text = f"{updated_text}\n\n[{prefix}]"
    return {
        "headline": updated_headline,
        "content_markdown": updated_markdown,
        "content_text": updated_text,
    }


def _refine_newsletter_text(
    *,
    headline: str,
    content_markdown: str,
    content_text: str,
    source_language: str,
    target_language: str,
    tone: str,
    context_level: str,
    user_instruction: str,
) -> dict[str, str]:
    prompt = f"""
You are editing one newsletter language variant.
Return JSON only with keys: headline, content_markdown, content_text.

Source language: {source_language}
Target language: {target_language}
Tone: {tone}
Context level: {context_level}
User instruction: {user_instruction}

Current headline:
{headline}

Current markdown:
{content_markdown}

Current text:
{content_text}

Constraints:
- Preserve factual claims and links.
- Keep concise structure.
- If target language differs, translate fully.
""".strip()

    parsed: dict[str, Any] | None = None
    try:
        if settings.llm_provider == "openai":
            parsed = _refine_with_openai(prompt=prompt)
        elif settings.llm_provider == "ollama":
            parsed = _refine_with_ollama(prompt=prompt)
        elif settings.llm_provider == "huggingface":
            parsed = _refine_with_huggingface(prompt=prompt)
    except Exception:
        parsed = None

    if parsed and parsed.get("headline") and parsed.get("content_markdown") and parsed.get("content_text"):
        return {
            "headline": str(parsed["headline"]),
            "content_markdown": str(parsed["content_markdown"]),
            "content_text": str(parsed["content_text"]),
        }

    return _fallback_refine(
        headline=headline,
        content_markdown=content_markdown,
        content_text=content_text,
        source_language=source_language,
        target_language=target_language,
        tone=tone,
        context_level=context_level,
        user_instruction=user_instruction,
    )


_newsletter_store: NewsletterDocumentStore | None = None


def get_newsletter_store() -> NewsletterDocumentStore:
    global _newsletter_store
    if _newsletter_store is None:
        _newsletter_store = NewsletterDocumentStore()
    return _newsletter_store
