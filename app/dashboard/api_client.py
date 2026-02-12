from __future__ import annotations

import os
from typing import Any
from urllib.parse import urlparse

import requests

_DEFAULT_API_BASE_URL = "http://127.0.0.1:8000"


def _normalized_api_base_url(raw: str | None) -> str:
    candidate = (raw or _DEFAULT_API_BASE_URL).rstrip("/")
    parsed = urlparse(candidate)
    if (parsed.hostname or "").lower() == "localhost":
        return candidate.replace("://localhost", "://127.0.0.1", 1)
    return candidate


API_BASE_URL = _normalized_api_base_url(os.getenv("API_BASE_URL"))
TIMEOUT_SECONDS = 30
PIPELINE_TIMEOUT_SECONDS = int(os.getenv("PIPELINE_TIMEOUT_SECONDS", "600"))


class ApiError(RuntimeError):
    pass


def _request(
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    json_payload: dict[str, Any] | None = None,
    timeout_seconds: int | float | None = None,
):
    url = f"{API_BASE_URL}{path}"
    timeout = timeout_seconds if timeout_seconds is not None else TIMEOUT_SECONDS
    try:
        response = requests.request(method, url, params=params, json=json_payload, timeout=timeout)
    except requests.exceptions.Timeout as exc:
        raise ApiError(f"Timeout for {url} after {timeout}s: {exc}") from exc
    except requests.exceptions.ConnectionError as exc:
        parsed = urlparse(API_BASE_URL)
        if (parsed.hostname or "").lower() == "localhost":
            fallback_base = API_BASE_URL.replace("://localhost", "://127.0.0.1", 1)
            fallback_url = f"{fallback_base}{path}"
            try:
                response = requests.request(
                    method,
                    fallback_url,
                    params=params,
                    json=json_payload,
                    timeout=timeout,
                )
            except requests.exceptions.Timeout as timeout_exc:
                raise ApiError(f"Timeout for {fallback_url} after {timeout}s: {timeout_exc}") from timeout_exc
            except requests.exceptions.ConnectionError as fallback_exc:
                raise ApiError(f"Connection error {fallback_url}: {fallback_exc}") from fallback_exc
        else:
            raise ApiError(f"Connection error {url}: {exc}") from exc
    if response.status_code >= 400:
        try:
            detail = response.json()
        except Exception:
            detail = response.text
        raise ApiError(f"{response.status_code} {url}: {detail}")
    if not response.content:
        return None
    return response.json()


def health() -> dict[str, Any]:
    return _request("GET", "/health")


def list_system_config() -> list[dict[str, Any]]:
    return _request("GET", "/system/config")


def update_system_config(key: str, value: str) -> dict[str, Any]:
    return _request("PUT", f"/system/config/{key}", json_payload={"value": value})


def list_system_secrets() -> list[dict[str, Any]]:
    return _request("GET", "/system/secrets")


def set_system_secret(key: str, value: str) -> dict[str, Any]:
    return _request("PUT", f"/system/secrets/{key}", json_payload={"value": value})


def clear_system_secret(key: str) -> dict[str, Any]:
    return _request("DELETE", f"/system/secrets/{key}")


def system_metrics(days: int = 14) -> dict[str, Any]:
    return _request("GET", "/system/metrics", params={"days": days})


def system_recovery(days: int = 14) -> dict[str, Any]:
    return _request("GET", "/system/recovery", params={"days": days})


def system_recent_logs(level: str | None = None, limit: int = 200) -> list[dict[str, Any]]:
    params: dict[str, Any] = {"limit": limit}
    if level:
        params["level"] = level
    return _request("GET", "/system/logs/recent", params=params)


def stats() -> dict[str, Any]:
    return _request("GET", "/stats")


def list_sources() -> list[dict[str, Any]]:
    return _request("GET", "/sources")


def list_source_health(window: int = 50) -> list[dict[str, Any]]:
    return _request("GET", "/sources/health", params={"window": window})


def create_source(payload: dict[str, Any]) -> dict[str, Any]:
    return _request("POST", "/sources", json_payload=payload)


def update_source(source_id: int, payload: dict[str, Any]) -> dict[str, Any]:
    return _request("PUT", f"/sources/{source_id}", json_payload=payload)


def toggle_source(source_id: int, enabled: bool) -> dict[str, Any]:
    return _request("POST", f"/sources/{source_id}/toggle", params={"enabled": enabled})


def delete_source(source_id: int) -> dict[str, Any]:
    return _request("DELETE", f"/sources/{source_id}")


def list_articles(params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    return _request("GET", "/articles", params=params)


def list_articles_page(params: dict[str, Any] | None = None) -> dict[str, Any]:
    return _request("GET", "/articles/page", params=params)


def update_article_status(article_id: int, status: str) -> dict[str, Any]:
    return _request("PATCH", f"/articles/{article_id}/status", json_payload={"status": status})


def get_cluster(cluster_id: int) -> dict[str, Any]:
    return _request("GET", f"/clusters/{cluster_id}")


def run_pipeline(force_post: bool = False, output_language: str | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"force_post": force_post}
    if output_language:
        payload["output_language"] = output_language
    return _request(
        "POST",
        "/pipeline/run",
        json_payload=payload,
        timeout_seconds=PIPELINE_TIMEOUT_SECONDS,
    )


def run_pipeline_async(force_post: bool = False, output_language: str | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"force_post": force_post}
    if output_language:
        payload["output_language"] = output_language
    return _request("POST", "/pipeline/run/async", json_payload=payload)


def recover_pipeline_run(run_id: str) -> dict[str, Any]:
    return _request("POST", f"/pipeline/runs/{run_id}/recover")


def list_runs(limit: int = 100) -> list[dict[str, Any]]:
    return _request("GET", "/pipeline/runs", params={"limit": limit})


def list_runs_page(limit: int = 50, offset: int = 0) -> dict[str, Any]:
    return _request("GET", "/pipeline/runs/page", params={"limit": limit, "offset": offset})


def list_run_logs(run_id: str) -> list[dict[str, Any]]:
    return _request("GET", f"/pipeline/runs/{run_id}/logs")


def list_run_logs_page(
    run_id: str,
    *,
    limit: int = 200,
    offset: int = 0,
    level: str | None = None,
) -> dict[str, Any]:
    params: dict[str, Any] = {"limit": limit, "offset": offset}
    if level:
        params["level"] = level
    return _request("GET", f"/pipeline/runs/{run_id}/logs/page", params=params)


def latest_post() -> dict[str, Any] | None:
    return _request("GET", "/posts/latest")


def latest_newsletter_document() -> dict[str, Any] | None:
    return _request("GET", "/newsletter/documents/latest")


def get_newsletter_document(document_id: str) -> dict[str, Any]:
    return _request("GET", f"/newsletter/documents/{document_id}")


def list_newsletter_versions(
    document_id: str,
    *,
    collection_id: str | None = None,
    language: str | None = None,
    limit: int = 20,
    offset: int = 0,
) -> dict[str, Any]:
    params: dict[str, Any] = {"limit": limit, "offset": offset}
    if collection_id:
        params["collection_id"] = collection_id
    if language:
        params["language"] = language
    return _request("GET", f"/newsletter/documents/{document_id}/versions", params=params)


def list_newsletter_documents_page(
    *,
    status: str | None = None,
    limit: int = 20,
    offset: int = 0,
) -> dict[str, Any]:
    params: dict[str, Any] = {"limit": limit, "offset": offset}
    if status:
        params["status"] = status
    return _request("GET", "/newsletter/documents/page", params=params)


def save_newsletter_draft(document_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return _request("POST", f"/newsletter/documents/{document_id}/save-draft", json_payload=payload)


def refine_newsletter_document(document_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return _request("POST", f"/newsletter/documents/{document_id}/refine", json_payload=payload)


def authorize_newsletter_document(document_id: str, note: str | None = None) -> dict[str, Any]:
    return _request(
        "POST",
        f"/newsletter/documents/{document_id}/authorize",
        json_payload={"note": note},
    )


def post_newsletter_to_x(document_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return _request("POST", f"/newsletter/documents/{document_id}/post-to-x", json_payload=payload)


def mark_newsletter_manual_posted(document_id: str, note: str | None = None) -> dict[str, Any]:
    return _request(
        "POST",
        f"/newsletter/documents/{document_id}/manual-posted",
        json_payload={"note": note},
    )


def delete_newsletter_document(document_id: str, note: str | None = None) -> dict[str, Any]:
    return _request(
        "POST",
        f"/newsletter/documents/{document_id}/delete",
        json_payload={"note": note},
    )


def rollback_newsletter_document(document_id: str, version_id: str, note: str | None = None) -> dict[str, Any]:
    return _request(
        "POST",
        f"/newsletter/documents/{document_id}/rollback",
        json_payload={"version_id": version_id, "note": note},
    )
