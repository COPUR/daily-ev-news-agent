# DEN media Shorts pipeline

In-repo stage worker for the Daily EV News media pipeline (news → 5N1K dialogue → reference cleanup → two-speaker TTS → audio QA → asset fetch → 9:16 render → human approval → publish).

Publish is disabled in this increment. Settings follow domain → dashboard screen → feature (see `nodejs/src/services/mediaPipeline/defaultSettings.ts`).

```bash
PYTHONPATH=. python3 -m media_pipeline.cli --stage news --run-id local --work-dir /tmp/mp --seed tesla-fsd-eu
cd nodejs && npm run media-pipeline:api   # 127.0.0.1:8010
curl -X POST http://127.0.0.1:8010/media-pipeline/runs -H 'content-type: application/json' -d '{"seed":"tesla-fsd-eu","trigger":"api","publish":false}'
```

Set `DEN_MEDIA_FEMALE_REF` to a consented local reference file (never committed). Optional hooks: `MEDIA_PIPELINE_TTS_HOOK`, `MEDIA_PIPELINE_RENDER_HOOK`.
