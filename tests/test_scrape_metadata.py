from app.services.connectors.scrape import _parse_published_at



def test_parse_published_at_iso():
    dt = _parse_published_at("2026-02-10T12:30:00Z")
    assert dt is not None
    assert dt.year == 2026
    assert dt.month == 2



def test_parse_published_at_with_format():
    dt = _parse_published_at("10/02/2026 18:45", datetime_format="%d/%m/%Y %H:%M")
    assert dt is not None
    assert dt.day == 10
    assert dt.month == 2
