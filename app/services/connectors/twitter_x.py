from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from app.core.config import get_settings
from app.services.connectors.base import ConnectorResult, IngestedRecord

settings = get_settings()



def fetch_x(
    source_config: dict[str, Any],
    *,
    source_name: str,
    auth_config: dict[str, Any] | None = None,
) -> ConnectorResult:
    result = ConnectorResult()

    bearer_token = (auth_config or {}).get("bearer_token") or settings.twitter_bearer_token
    if not bearer_token:
        result.warnings.append("X connector unconfigured: missing TWITTER_BEARER_TOKEN")
        return result

    handle = source_config.get("handle")
    if not handle:
        result.errors.append("Missing handle for X source")
        return result

    fetch_limit = int(source_config.get("fetch_limit", 20))
    since_id = source_config.get("last_seen_id")

    try:
        import tweepy

        client = tweepy.Client(bearer_token=bearer_token)
        user = client.get_user(username=handle)
        if not user or not user.data:
            result.errors.append(f"Could not resolve X user: {handle}")
            return result

        params: dict[str, Any] = {
            "id": user.data.id,
            "max_results": max(5, min(fetch_limit, 100)),
            "tweet_fields": ["created_at", "text", "author_id"],
            "exclude": ["retweets", "replies"],
        }
        if since_id:
            params["since_id"] = since_id

        tweets = client.get_users_tweets(**params)
        if not tweets or not tweets.data:
            return result

        latest_id = None
        for tweet in tweets.data:
            tweet_id = str(tweet.id)
            latest_id = max(latest_id or tweet_id, tweet_id)
            published_at = tweet.created_at
            if published_at and published_at.tzinfo is None:
                published_at = published_at.replace(tzinfo=timezone.utc)

            link = f"https://x.com/{handle}/status/{tweet_id}"
            text = (tweet.text or "").strip()
            result.records.append(
                IngestedRecord(
                    external_id=tweet_id,
                    title=text[:140] if text else link,
                    url=link,
                    published_at=published_at or datetime.now(timezone.utc),
                    author=handle,
                    summary=text,
                    payload={"tweet_id": tweet_id},
                )
            )

        if latest_id:
            result.source_config_updates["last_seen_id"] = latest_id
    except Exception as exc:
        result.errors.append(f"X connector error ({source_name}): {exc}")

    return result
