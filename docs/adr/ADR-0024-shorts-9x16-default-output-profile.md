---
status: accepted
approved-by: the owner (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, application + technology architects, DEN chief
---
# ADR-0024: Vertical 9:16 Shorts is the default video output profile

## Context and Problem Statement
The first cut was 1280x720 landscape. DEN videos are consumed as Shorts/Reels/TikTok and in the X mobile app, all vertical.

## Decision Drivers
* Platform specs: YouTube Shorts, Instagram Reels and TikTok recommend 1080x1920 (9:16); X API media upload documents a 1280x1024 ceiling, so an X-specific 720x1280 rendition is safer.
* Captions must not be hidden by platform UI overlays.

## Considered Options
1. Keep 16:9 landscape.
2. Single 1080x1920 output for all platforms.
3. **Named profiles with `shorts_9x16` default** plus derived `x_portrait_720x1280` and optional `landscape_16x9` (chosen).

## Decision Outcome
Option 3. `shorts_9x16`: 1080x1920, 30 fps, H.264 High ~8 Mbps, AAC 128 kbps 48 kHz, hard cap 45 s (all platforms allow ≥60 s). Safe zone (union of YT/IG/TikTok overlays): left 120, right 192, top 240, bottom 470 px. Renderer asserts every text bounding box lies inside the safe zone and fails the build otherwise.

### Consequences
* Good: no cropped text; one config switch per platform.
* Bad: two renditions to store; X rendition is lower resolution.
