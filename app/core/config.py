from functools import lru_cache
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "Daily EV News Agent"
    app_env: str = "local"
    app_host: str = "0.0.0.0"
    app_port: int = 8000

    database_url: str = "sqlite:///./ev_news.db"
    log_level: str = "INFO"

    user_agent: str = "DailyEVNewsAgent/1.0 (+local-first; contact: local-admin)"
    request_timeout_seconds: int = 25
    request_rate_limit_seconds: float = 1.5

    daily_post_hour_utc: int = 0
    daily_post_minute_utc: int = 5
    daily_items_min: int = 3
    daily_items_max: int = 7
    daily_items_default: int = 5

    llm_provider: Literal["none", "openai", "ollama", "huggingface"] = "none"
    daily_post_language: Literal["en", "tr"] = "en"
    openai_api_key: str | None = None
    openai_model: str = "gpt-4o-mini"
    ollama_base_url: str = "http://localhost:11434"
    ollama_model: str = "llama3.1:8b"
    huggingface_model_id: str = "ytu-ce-cosmos/turkish-gpt2-large-750m-instruct-v0.1"
    huggingface_max_new_tokens: int = 700
    huggingface_temperature: float = 0.25
    xai_api_key: str | None = None
    xai_base_url: str = "https://api.x.ai/v1"
    xai_model: str = "grok-4-0709"

    twitter_bearer_token: str | None = None
    twitter_api_key: str | None = None
    twitter_api_secret: str | None = None
    twitter_access_token: str | None = None
    twitter_access_token_secret: str | None = None
    twitter_post_handle: str | None = None

    serper_api_key: str | None = None
    serper_endpoint: str = "https://google.serper.dev/search"

    embedding_backend: Literal["sentence-transformers", "local"] = "sentence-transformers"
    embedding_model_name: str = "sentence-transformers/all-MiniLM-L6-v2"
    embedding_local_files_only: bool = True

    default_language: str = "en"
    default_schedule_timezone: str = "UTC"

    max_scrape_list_pages: int = 3
    max_scrape_links_per_page: int = 25
    max_enrich_items_per_run: int = 30

    connector_max_retries: int = 3
    connector_retry_initial_delay_seconds: float = 1.0
    connector_retry_backoff_multiplier: float = 2.0
    connector_retry_max_delay_seconds: float = 10.0

    pipeline_step_max_retries: int = 2
    pipeline_step_retry_initial_delay_seconds: float = 0.5
    pipeline_step_retry_backoff_multiplier: float = 2.0
    pipeline_step_retry_max_delay_seconds: float = 5.0

    db_init_max_retries: int = 20
    db_init_retry_delay_seconds: float = 2.0

    newsletter_nosql_path: str = "./.runtime/newsletter_documents.json"
    supported_scrape_languages_csv: str = (
        "en,tr,zh,ru,uk,fr,de,es,it,pt,nl,pl,sv,no,fi,da,cs,ro,hu,el,bg,sr,hr,sk,sl,et,lv,lt"
    )

    @property
    def daily_items(self) -> int:
        return max(self.daily_items_min, min(self.daily_items_default, self.daily_items_max))

    @property
    def supported_scrape_languages(self) -> list[str]:
        values = [item.strip().lower() for item in self.supported_scrape_languages_csv.split(",") if item.strip()]
        return sorted(set(values))


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
