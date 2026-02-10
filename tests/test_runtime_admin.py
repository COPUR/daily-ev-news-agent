from pathlib import Path

from dotenv import dotenv_values

from app.services import runtime_admin


def _use_temp_env(monkeypatch, tmp_path: Path) -> Path:
    env_path = tmp_path / ".env"
    monkeypatch.setattr(runtime_admin, "env_file_path", lambda: env_path)
    return env_path


def test_mask_secret():
    assert runtime_admin.mask_secret("") is None
    assert runtime_admin.mask_secret("abc123") == "******"
    assert runtime_admin.mask_secret("abcdefghijkl") == "abc***kl"


def test_update_config_item_persists_to_env(monkeypatch, tmp_path):
    env_path = _use_temp_env(monkeypatch, tmp_path)
    runtime_admin.get_settings.cache_clear()
    monkeypatch.delenv("DAILY_ITEMS_DEFAULT", raising=False)

    row = runtime_admin.update_config_item("DAILY_ITEMS_DEFAULT", "6")
    values = dotenv_values(env_path)

    assert row["key"] == "DAILY_ITEMS_DEFAULT"
    assert row["value"] == "6"
    assert values.get("DAILY_ITEMS_DEFAULT") == "6"


def test_set_and_clear_secret(monkeypatch, tmp_path):
    env_path = _use_temp_env(monkeypatch, tmp_path)
    runtime_admin.get_settings.cache_clear()
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    runtime_admin.set_secret("OPENAI_API_KEY", "sk-test-abc123")
    values = dotenv_values(env_path)
    assert values.get("OPENAI_API_KEY") == "sk-test-abc123"

    listed = runtime_admin.list_secrets()
    openai_row = next(item for item in listed if item["key"] == "OPENAI_API_KEY")
    assert openai_row["configured"] is True
    assert openai_row["masked_preview"] == "sk-***23"

    runtime_admin.clear_secret("OPENAI_API_KEY")
    values_after = dotenv_values(env_path)
    assert values_after.get("OPENAI_API_KEY") is None
