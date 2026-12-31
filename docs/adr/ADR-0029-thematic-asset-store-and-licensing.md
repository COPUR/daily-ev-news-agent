---
status: accepted
approved-by: the owner (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, data + technology architects, DEN chief
---
# ADR-0029: Thematic asset store (S3-compatible, self-hosted) and licensed-only scraping

## Context and Problem Statement
The owner wants topic-related background videos and photos, stored in an S3 store and scraped automatically, with licences respected.

## Decision Drivers
* Free and local; S3 API so production can swap to any S3.
* Only reusable licences; attribution stored with each object.
* Upstream MinIO stopped distributing images (Docker Hub repo removed, Quay requires auth since Sept 2026; repository archived Feb 2026).

## Considered Options
1. Local folder.
2. **MinIO-compatible server `pgsty/silo` (maintained MinIO fork, AGPLv3, same env/ports/CLI)** in Docker, on-demand profile `assets` (chosen).
3. SeaweedFS / Garage (different config surface).

## Decision Outcome
Option 2: compose `den-assets stand-in: compose.yml` (service `den-minio`, loopback ports 9100 API / 9101 console, 512 MB limit, restart no, profile `assets`, not essential). Bucket `den-thematic-assets` (versioned). Root credentials only in gitignored chmod-600 `minio.env` (DEN-97 vault later). Scraper `asset_scraper.py`: Wikimedia Commons API (no key) using standard thumbnail sizes and polite delays; Pexels/Pixabay/Unsplash adapters are enabled only if their API key exists in the vault. Accepted licences: CC0, public domain, CC BY, CC BY-SA; NC/ND rejected. Title relevance filter plus blocklist. Each object stores licence, author, source URL, licence URL and attribution as S3 metadata, and `manifest.json` is written to the bucket. Credits go into the video's source line and the publish reply/description (`credits.txt`).

### Consequences
* Good: reproducible, licence-auditable backgrounds.
* Bad: Commons rate limits (HTTP 429), so caching and back-off are needed; Commons has few vertical driving videos, so photos with a Ken Burns effect fill gaps.
