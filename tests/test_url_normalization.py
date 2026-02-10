from app.services.url_utils import canonical_domain, normalize_url



def test_normalize_url_removes_tracking_and_www():
    raw = "https://www.example.com/news/ev?utm_source=x&utm_medium=y&id=123&fbclid=ABC#section"
    assert normalize_url(raw) == "https://example.com/news/ev?id=123"



def test_canonical_domain_handles_ports():
    raw = "https://www.example.com:443/path"
    assert canonical_domain(raw) == "example.com"
