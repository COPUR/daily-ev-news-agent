from __future__ import annotations

from app.api.main import app


def test_newsletter_page_route_declared_before_document_route():
    route_paths = [getattr(route, "path", "") for route in app.router.routes]
    page_path = "/newsletter/documents/page"
    document_path = "/newsletter/documents/{document_id}"

    assert page_path in route_paths
    assert document_path in route_paths
    assert route_paths.index(page_path) < route_paths.index(document_path)
