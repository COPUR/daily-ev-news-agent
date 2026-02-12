from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import dotenv_values, set_key, unset_key

from app.core.config import get_settings


@dataclass(frozen=True)
class ConfigSpec:
    env_key: str
    settings_field: str
    value_type: str
    description: str
    choices: tuple[str, ...] = ()


CONFIG_SPECS: tuple[ConfigSpec, ...] = (
    ConfigSpec("LOG_LEVEL", "log_level", "str", "Application log level", ("DEBUG", "INFO", "WARNING", "ERROR")),
    ConfigSpec("REQUEST_TIMEOUT_SECONDS", "request_timeout_seconds", "int", "HTTP request timeout seconds"),
    ConfigSpec(
        "REQUEST_RATE_LIMIT_SECONDS",
        "request_rate_limit_seconds",
        "float",
        "Delay between polite scrape requests",
    ),
    ConfigSpec("DAILY_POST_HOUR_UTC", "daily_post_hour_utc", "int", "Daily schedule hour (UTC)"),
    ConfigSpec("DAILY_POST_MINUTE_UTC", "daily_post_minute_utc", "int", "Daily schedule minute (UTC)"),
    ConfigSpec("DAILY_ITEMS_MIN", "daily_items_min", "int", "Minimum selected items per daily post"),
    ConfigSpec("DAILY_ITEMS_MAX", "daily_items_max", "int", "Maximum selected items per daily post"),
    ConfigSpec("DAILY_ITEMS_DEFAULT", "daily_items_default", "int", "Default selected items per daily post"),
    ConfigSpec("LLM_PROVIDER", "llm_provider", "str", "Daily post model provider", ("none", "openai", "ollama", "huggingface")),
    ConfigSpec("DAILY_POST_LANGUAGE", "daily_post_language", "str", "Daily post output language", ("en", "tr")),
    ConfigSpec("OPENAI_MODEL", "openai_model", "str", "OpenAI model name"),
    ConfigSpec("OLLAMA_BASE_URL", "ollama_base_url", "str", "Ollama base URL"),
    ConfigSpec("OLLAMA_MODEL", "ollama_model", "str", "Ollama model name"),
    ConfigSpec("HUGGINGFACE_MODEL_ID", "huggingface_model_id", "str", "HuggingFace model id"),
    ConfigSpec("HUGGINGFACE_MAX_NEW_TOKENS", "huggingface_max_new_tokens", "int", "HF generation max new tokens"),
    ConfigSpec("HUGGINGFACE_TEMPERATURE", "huggingface_temperature", "float", "HF generation temperature"),
    ConfigSpec("XAI_BASE_URL", "xai_base_url", "str", "xAI API base URL"),
    ConfigSpec("XAI_MODEL", "xai_model", "str", "xAI model name"),
    ConfigSpec("TWITTER_POST_HANDLE", "twitter_post_handle", "str", "Target X account handle for posting"),
    ConfigSpec("SERPER_ENDPOINT", "serper_endpoint", "str", "Serper API endpoint"),
    ConfigSpec("EMBEDDING_BACKEND", "embedding_backend", "str", "Embedding backend", ("sentence-transformers", "local")),
    ConfigSpec("EMBEDDING_MODEL_NAME", "embedding_model_name", "str", "Embedding model name"),
    ConfigSpec(
        "EMBEDDING_LOCAL_FILES_ONLY",
        "embedding_local_files_only",
        "bool",
        "Use only locally cached embedding model files (no network download)",
    ),
    ConfigSpec("MAX_SCRAPE_LIST_PAGES", "max_scrape_list_pages", "int", "Max scrape list pages per source"),
    ConfigSpec("MAX_SCRAPE_LINKS_PER_PAGE", "max_scrape_links_per_page", "int", "Max scrape links per list page"),
    ConfigSpec("MAX_ENRICH_ITEMS_PER_RUN", "max_enrich_items_per_run", "int", "Max enrich operations per pipeline run"),
    ConfigSpec("CONNECTOR_MAX_RETRIES", "connector_max_retries", "int", "Connector max retries"),
    ConfigSpec(
        "CONNECTOR_RETRY_INITIAL_DELAY_SECONDS",
        "connector_retry_initial_delay_seconds",
        "float",
        "Connector retry initial delay seconds",
    ),
    ConfigSpec(
        "CONNECTOR_RETRY_BACKOFF_MULTIPLIER",
        "connector_retry_backoff_multiplier",
        "float",
        "Connector retry backoff multiplier",
    ),
    ConfigSpec(
        "CONNECTOR_RETRY_MAX_DELAY_SECONDS",
        "connector_retry_max_delay_seconds",
        "float",
        "Connector retry max delay seconds",
    ),
    ConfigSpec("PIPELINE_STEP_MAX_RETRIES", "pipeline_step_max_retries", "int", "Pipeline step max retries"),
    ConfigSpec(
        "PIPELINE_STEP_RETRY_INITIAL_DELAY_SECONDS",
        "pipeline_step_retry_initial_delay_seconds",
        "float",
        "Pipeline step retry initial delay seconds",
    ),
    ConfigSpec(
        "PIPELINE_STEP_RETRY_BACKOFF_MULTIPLIER",
        "pipeline_step_retry_backoff_multiplier",
        "float",
        "Pipeline step retry backoff multiplier",
    ),
    ConfigSpec(
        "PIPELINE_STEP_RETRY_MAX_DELAY_SECONDS",
        "pipeline_step_retry_max_delay_seconds",
        "float",
        "Pipeline step retry max delay seconds",
    ),
    ConfigSpec("NEWSLETTER_NOSQL_PATH", "newsletter_nosql_path", "str", "NoSQL newsletter document store path"),
    ConfigSpec(
        "SUPPORTED_SCRAPE_LANGUAGES_CSV",
        "supported_scrape_languages_csv",
        "str",
        "Comma-separated language codes accepted by multilingual scraping",
    ),
)

SECRET_KEYS: tuple[str, ...] = (
    "OPENAI_API_KEY",
    "TWITTER_BEARER_TOKEN",
    "TWITTER_API_KEY",
    "TWITTER_API_SECRET",
    "TWITTER_ACCESS_TOKEN",
    "TWITTER_ACCESS_TOKEN_SECRET",
    "SERPER_API_KEY",
    "XAI_API_KEY",
)

_CONFIG_BY_KEY = {item.env_key: item for item in CONFIG_SPECS}
_SECRET_KEY_SET = set(SECRET_KEYS)


def env_file_path() -> Path:
    return Path(".env").resolve()


def ensure_env_file() -> Path:
    path = env_file_path()
    if not path.exists():
        path.touch()
    return path


def mask_secret(value: str | None) -> str | None:
    if not value:
        return None
    if len(value) <= 6:
        return "*" * len(value)
    return f"{value[:3]}***{value[-2:]}"


def _coerce_config_value(spec: ConfigSpec, value: str) -> str:
    raw = value.strip()
    if not raw:
        raise ValueError("value cannot be empty")

    if spec.choices and raw not in spec.choices:
        raise ValueError(f"value must be one of: {', '.join(spec.choices)}")

    if spec.value_type == "int":
        return str(int(raw))
    if spec.value_type == "float":
        return str(float(raw))
    if spec.value_type == "bool":
        lowered = raw.lower()
        if lowered in {"1", "true", "yes", "on"}:
            return "true"
        if lowered in {"0", "false", "no", "off"}:
            return "false"
        raise ValueError("invalid boolean value")

    return raw


def list_config_items() -> list[dict[str, object]]:
    settings = get_settings()
    rows: list[dict[str, object]] = []
    for spec in CONFIG_SPECS:
        value = getattr(settings, spec.settings_field)
        rows.append(
            {
                "key": spec.env_key,
                "value": str(value),
                "value_type": spec.value_type,
                "description": spec.description,
                "choices": list(spec.choices) if spec.choices else None,
            }
        )
    return rows


def update_config_item(key: str, value: str) -> dict[str, object]:
    spec = _CONFIG_BY_KEY.get(key)
    if not spec:
        raise KeyError(f"unsupported config key: {key}")

    normalized = _coerce_config_value(spec, value)
    path = ensure_env_file()
    set_key(path.as_posix(), spec.env_key, normalized)
    os.environ[spec.env_key] = normalized
    get_settings.cache_clear()

    settings = get_settings()
    effective_value = str(getattr(settings, spec.settings_field))
    return {
        "key": spec.env_key,
        "value": effective_value,
        "value_type": spec.value_type,
        "description": spec.description,
        "choices": list(spec.choices) if spec.choices else None,
    }


def list_secrets() -> list[dict[str, object]]:
    env_values = dotenv_values(ensure_env_file())
    rows: list[dict[str, object]] = []
    for key in SECRET_KEYS:
        value = os.getenv(key) or env_values.get(key)
        masked = mask_secret(value)
        rows.append(
            {
                "key": key,
                "configured": bool(value),
                "masked_preview": masked,
            }
        )
    return rows


def set_secret(key: str, value: str) -> dict[str, object]:
    if key not in _SECRET_KEY_SET:
        raise KeyError(f"unsupported secret key: {key}")
    if not value.strip():
        raise ValueError("secret value cannot be empty")

    path = ensure_env_file()
    set_key(path.as_posix(), key, value.strip())
    os.environ[key] = value.strip()
    get_settings.cache_clear()
    return {
        "key": key,
        "configured": True,
        "masked_preview": mask_secret(value.strip()),
    }


def clear_secret(key: str) -> dict[str, object]:
    if key not in _SECRET_KEY_SET:
        raise KeyError(f"unsupported secret key: {key}")

    path = ensure_env_file()
    unset_key(path.as_posix(), key, quote_mode="always")
    os.environ.pop(key, None)
    get_settings.cache_clear()
    return {
        "key": key,
        "configured": False,
        "masked_preview": None,
    }
