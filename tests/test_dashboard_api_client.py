import importlib

from app.dashboard import api_client


def test_normalized_api_base_url_localhost_rewrite():
    value = api_client._normalized_api_base_url("http://localhost:8000/")
    assert value == "http://127.0.0.1:8000"


def test_normalized_api_base_url_preserves_non_localhost():
    value = api_client._normalized_api_base_url("https://example.com/api/")
    assert value == "https://example.com/api"


def test_api_base_url_loaded_from_env_is_normalized(monkeypatch):
    monkeypatch.setenv("API_BASE_URL", "http://localhost:8000")
    reloaded = importlib.reload(api_client)
    try:
        assert reloaded.API_BASE_URL == "http://127.0.0.1:8000"
    finally:
        importlib.reload(reloaded)


def test_run_pipeline_async_uses_async_endpoint(monkeypatch):
    captured: dict[str, object] = {}

    def _fake_request(method, path, **kwargs):
        captured["method"] = method
        captured["path"] = path
        captured["json_payload"] = kwargs.get("json_payload")
        return {"run_id": "x", "status": "running"}

    monkeypatch.setattr(api_client, "_request", _fake_request)
    result = api_client.run_pipeline_async(force_post=True, output_language="tr")

    assert result["status"] == "running"
    assert captured["method"] == "POST"
    assert captured["path"] == "/pipeline/run/async"
    assert captured["json_payload"] == {"force_post": True, "output_language": "tr"}


def test_list_newsletter_versions_uses_expected_endpoint(monkeypatch):
    captured: dict[str, object] = {}

    def _fake_request(method, path, **kwargs):
        captured["method"] = method
        captured["path"] = path
        captured["params"] = kwargs.get("params")
        return {"items": [], "total": 0}

    monkeypatch.setattr(api_client, "_request", _fake_request)
    result = api_client.list_newsletter_versions(
        "doc-1",
        collection_id="collection-2026-02-11",
        language="tr",
        limit=10,
        offset=5,
    )

    assert result["total"] == 0
    assert captured["method"] == "GET"
    assert captured["path"] == "/newsletter/documents/doc-1/versions"
    assert captured["params"] == {
        "limit": 10,
        "offset": 5,
        "collection_id": "collection-2026-02-11",
        "language": "tr",
    }


def test_rollback_newsletter_document_uses_expected_endpoint(monkeypatch):
    captured: dict[str, object] = {}

    def _fake_request(method, path, **kwargs):
        captured["method"] = method
        captured["path"] = path
        captured["json_payload"] = kwargs.get("json_payload")
        return {"id": "doc-1", "status": "draft"}

    monkeypatch.setattr(api_client, "_request", _fake_request)
    result = api_client.rollback_newsletter_document("doc-1", "ver-9", note="restore")

    assert result["status"] == "draft"
    assert captured["method"] == "POST"
    assert captured["path"] == "/newsletter/documents/doc-1/rollback"
    assert captured["json_payload"] == {"version_id": "ver-9", "note": "restore"}
