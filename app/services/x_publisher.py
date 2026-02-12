from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from app.core.config import get_settings

settings = get_settings()


class XPublishError(RuntimeError):
    pass


@dataclass
class XPublishResult:
    tweet_id: str
    url: str
    posted_at: str


def _require_posting_credentials() -> tuple[str, str, str, str]:
    api_key = settings.twitter_api_key
    api_secret = settings.twitter_api_secret
    access_token = settings.twitter_access_token
    access_secret = settings.twitter_access_token_secret
    if not all([api_key, api_secret, access_token, access_secret]):
        raise XPublishError(
            "X posting is unconfigured. Set TWITTER_API_KEY, TWITTER_API_SECRET, TWITTER_ACCESS_TOKEN, and TWITTER_ACCESS_TOKEN_SECRET."
        )
    return api_key, api_secret, access_token, access_secret


def _trim_post_text(text: str, *, max_chars: int = 280) -> str:
    payload = (text or "").strip()
    if not payload:
        raise XPublishError("X post content is empty")
    if len(payload) <= max_chars:
        return payload
    if max_chars < 10:
        return payload[:max_chars]
    return payload[: max_chars - 1].rstrip() + "…"


def build_x_post_text(*, headline: str, content_text: str, language: str) -> str:
    heading = (headline or "").strip()
    body = (content_text or "").strip()
    if not heading and not body:
        raise XPublishError("Cannot build X post text from empty newsletter content")

    first_lines = [line.strip() for line in body.splitlines() if line.strip()]
    summary = first_lines[0] if first_lines else ""
    lang_tag = "#TR" if (language or "").lower() == "tr" else "#EN"
    text = " | ".join(item for item in [heading, summary] if item)
    if lang_tag not in text:
        text = f"{text} {lang_tag}".strip()
    return _trim_post_text(text)


def post_to_x(*, text: str) -> XPublishResult:
    api_key, api_secret, access_token, access_secret = _require_posting_credentials()
    payload = _trim_post_text(text)

    try:
        import tweepy
    except Exception as exc:  # pragma: no cover - environment dependent
        raise XPublishError("tweepy is required for X posting") from exc

    try:
        client = tweepy.Client(
            consumer_key=api_key,
            consumer_secret=api_secret,
            access_token=access_token,
            access_token_secret=access_secret,
        )
        response = client.create_tweet(text=payload)
        data = getattr(response, "data", None) or {}
        tweet_id = str(data.get("id") or "")
        if not tweet_id:
            raise XPublishError("X post failed: missing tweet id in response")

        verification = client.get_tweet(id=tweet_id)
        if not verification or not getattr(verification, "data", None):
            raise XPublishError(f"X post verification failed for tweet_id={tweet_id}")

        handle = (settings.twitter_post_handle or "").strip().lstrip("@")
        if handle:
            url = f"https://x.com/{handle}/status/{tweet_id}"
        else:
            url = f"https://x.com/i/web/status/{tweet_id}"

        return XPublishResult(
            tweet_id=tweet_id,
            url=url,
            posted_at=datetime.now(timezone.utc).isoformat(),
        )
    except XPublishError:
        raise
    except Exception as exc:  # pragma: no cover - network dependent
        raise XPublishError(f"X post failed: {exc}") from exc
