from __future__ import annotations

from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

TRACKING_QUERY_PREFIXES = ("utm_",)
TRACKING_QUERY_KEYS = {
    "gclid",
    "fbclid",
    "mc_cid",
    "mc_eid",
    "igshid",
    "mkt_tok",
    "ref",
    "ref_src",
    "spm",
    "campaign",
    "source",
}


def normalize_url(url: str) -> str:
    parsed = urlparse(url.strip())

    scheme = (parsed.scheme or "https").lower()
    netloc = parsed.netloc.lower().strip()
    if netloc.startswith("www."):
        netloc = netloc[4:]
    if scheme == "http" and netloc.endswith(":80"):
        netloc = netloc[:-3]
    if scheme == "https" and netloc.endswith(":443"):
        netloc = netloc[:-4]

    path = parsed.path or "/"
    if path != "/":
        path = path.rstrip("/")
        if not path.startswith("/"):
            path = f"/{path}"

    clean_params: list[tuple[str, str]] = []
    for key, value in parse_qsl(parsed.query, keep_blank_values=False):
        k = key.lower()
        if k.startswith(TRACKING_QUERY_PREFIXES) or k in TRACKING_QUERY_KEYS:
            continue
        clean_params.append((key, value))

    query = urlencode(clean_params, doseq=True)
    return urlunparse((scheme, netloc, path, "", query, ""))


def canonical_domain(url: str) -> str:
    parsed = urlparse(url)
    host = parsed.netloc.lower().strip()
    if host.startswith("www."):
        host = host[4:]
    if ":" in host:
        host = host.split(":", 1)[0]
    return host
