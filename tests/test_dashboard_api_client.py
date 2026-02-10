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
