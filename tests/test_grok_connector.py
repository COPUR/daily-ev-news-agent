from app.services.connectors.grok import fetch_grok


class _DummyResponse:
    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        return None

    def json(self):
        return self._payload



def test_fetch_grok_unconfigured_returns_warning():
    # Force unconfigured branch even if local env has a key.
    from app.services.connectors import grok as grok_module

    grok_module.settings.xai_api_key = None
    result = fetch_grok({"query": "ev news"}, source_name="grok-source", auth_config={})
    assert result.records == []
    assert any("unconfigured" in warning.lower() for warning in result.warnings)



def test_fetch_grok_parses_records(monkeypatch):
    payload = {
        "output": [
            {
                "type": "message",
                "content": [
                    {
                        "type": "output_text",
                        "text": '{"items":[{"title":"Battery plant expansion announced","url":"https://example.com/news/battery","summary":"Capacity increased to 20 GWh","published_at":"2026-02-10T08:00:00Z","source":"Example News"}]}'
                    }
                ],
            }
        ]
    }

    monkeypatch.setattr(
        "app.services.connectors.grok.requests.post",
        lambda *args, **kwargs: _DummyResponse(payload),
    )

    result = fetch_grok(
        {"query": "latest EV battery SDV news", "max_items": 5},
        source_name="grok-source",
        auth_config={"api_key": "test-key"},
    )

    assert len(result.records) == 1
    item = result.records[0]
    assert item.title == "Battery plant expansion announced"
    assert item.url == "https://example.com/news/battery"
    assert item.author == "Example News"
