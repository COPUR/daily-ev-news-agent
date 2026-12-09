---
status: accepted
approved-by: Ali Çopur (2026-12-09), in place of the four-architect BDAT Phase-0 review
date: 2026-12-07
deciders: owner, BDAT architects (business, data, application, technology), DEN chief
---
# ADR-0023: Cluster all DEN media/publishing settings as domain → dashboard screen → feature

## Context and Problem Statement
The DEN media/X stand-in used a flat YAML (`voice`, `video`, `x`, ...). The owner requires every setting to be configurable from the dashboard and grouped the way DEN settings already are. The repo already groups settings in `nodejs/src/services/runtimeAdmin.ts` (`CONFIG_SPECS` key/type/description/choices + `SECRET_KEYS` allow-list, served by `/system/config` and `/system/secrets`), in the dashboard tabs / Install wizard (`nodejs/public/dashboard/index.html`), and in `env.ts` / `.env.example` sections. There was no explicit domain/screen/feature schema.

## Decision Drivers
* One mental model for operators: a setting lives on exactly one screen.
* Twelve-Factor: env overrides and no secrets in config.
* Reuse the existing `ConfigSpec` shape so the runtime admin service can serve the new keys.

## Considered Options
1. Keep the flat YAML.
2. Group by pipeline stage only.
3. **domain → dashboard screen → feature → key** (chosen).

## Decision Outcome
Chosen option 3. Domains: `editorial`, `media`, `publishing`, `credentials`. Screens: Config, Story pipeline, HITL Publish, Published, Vault. Features: brand, anonymity, editorial_profile, tone, sources, dialogue, script_5n1k, tts_voice, audio_qa, loudness, video_profile, thematic_assets, background, x_publish, budget, metrics_read, x_oauth2, connectors.
Schema: `den_video.config.schema.yaml` (generated, `ConfigSpec`-shaped plus domain/screen/feature, enum/min/max). Env override: `DEN_VIDEO_<DOMAIN>__<SCREEN>__<FEATURE>__<KEY>`. Secrets appear only as vault/env references named after `SECRET_KEYS`.

### Consequences
* Good: the dashboard can render each screen straight from the schema; validation runs before every job.
* Bad: deeper key paths; the stand-in YAML must be migrated into the runtime admin service (DEN-96/DEN-99).

## More Information
Stand-in files: `den-x-test stand-in: den_video.config.yaml`, `den_video.config.schema.yaml`, `SETTINGS_MAP.md`.
