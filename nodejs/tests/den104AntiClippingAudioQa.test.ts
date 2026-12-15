import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { afterEach, describe, expect, it } from "vitest";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { HttpMediaStageWorker } from "../src/infrastructure/mediaPipeline/httpWorker.js";
import {
  MediaPipelineService,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
  buildAudioQaPlan,
  evaluateFinalAudioQa,
  resolveSentenceEdgeClips,
  validateAudioQaSettings,
} from "../src/services/mediaPipeline/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("DEN-104 anti-clipping audio QA stage (ADR-0028)", () => {
  it("validates media.config.audio_qa schema & env defaults (VAD -30 dB, 120/180 ms pad, 20 ms fade, 30 ms crossfade, atempo <= 1.03)", () => {
    const settings = resolveMediaPipelineSettingsFromEnv({});
    validateMediaPipelineSettings(settings);

    const audioQa = settings.domains.media.screens.config.features.audio_qa as Record<string, unknown>;
    const validated = validateAudioQaSettings(audioQa);
    expect(validated).toMatchObject({
      per_sentence_synthesis: true,
      vad_trim: { rel_db: -30, margin_pre_ms: 120, margin_post_ms: 200 },
      edge_fade_ms: 20,
      pad_pre_ms: 120,
      pad_post_ms: 180,
      sentence_gap_ms: 140,
      turn_gap_ms: 260,
      crossfade_ms: 30,
      edge_clip_rel_db: -24,
      edge_clip_window_ms: 25,
      max_resynth_retries: 2,
      placed_edge_rel_db: -30,
      placed_edge_window_ms: 60,
      max_atempo: 1.03,
    });

    const plan = buildAudioQaPlan(settings);
    expect(plan.maxAtempo).toBe(1.03);
    expect(plan.edgeClipRelDb).toBe(-24);
    expect(plan.placedEdgeRelDb).toBe(-30);

    // atempo above 1.03 is rejected per ADR-0028
    expect(() =>
      validateAudioQaSettings({
        ...audioQa,
        max_atempo: 1.08,
      }),
    ).toThrow(/atempo|1\.03/i);

    // Default .env.example parses cleanly
    const envExamplePath = path.resolve(import.meta.dirname, "../.env.example");
    const parsedExample = dotenv.parse(fs.readFileSync(envExamplePath, "utf8"));
    const exampleSettings = resolveMediaPipelineSettingsFromEnv(parsedExample);
    expect(validateAudioQaSettings(exampleSettings.domains.media.screens.config.features.audio_qa)).toMatchObject({
      max_atempo: 1.03,
      edge_fade_ms: 20,
    });
  });

  it("detects a clipped onset/offset within 24 dB in first/last 25 ms, re-synthesizes with next seed (max 2 retries), and logs events", async () => {
    const result = await resolveSentenceEdgeClips(
      [
        {
          sentence_id: "s1",
          text: "Elektrikli araç satışları arttı.",
          seed: 100,
          onset_25ms_rel_db: -18.5, // clipped! within 24 dB of peak (-18.5 > -24)
          offset_25ms_rel_db: -35.0,
          retries: [
            { seed: 101, onset_25ms_rel_db: -21.0, offset_25ms_rel_db: -34.0 }, // retry 1 still clipped
            { seed: 102, onset_25ms_rel_db: -29.5, offset_25ms_rel_db: -36.0 }, // retry 2 clean
          ],
        },
        {
          sentence_id: "s2",
          text: "Şarj istasyonları yaygınlaşıyor.",
          seed: 200,
          onset_25ms_rel_db: -31.0,
          offset_25ms_rel_db: -32.0,
        },
      ],
      { edgeClipRelDb: -24, maxResynthRetries: 2 },
    );

    expect(result.totalResyntheses).toBe(2);
    expect(result.cleanSentences.find((s: { sentence_id: string; seed: number }) => s.sentence_id === "s1")?.seed).toBe(102);
    expect(result.clipEvents).toHaveLength(2);
    expect(result.clipEvents[0]).toMatchObject({
      sentence_id: "s1",
      edge: "onset",
      seed_from: 100,
      seed_to: 101,
      retry_index: 1,
      resolved: false,
    });
    expect(result.clipEvents[1]).toMatchObject({
      sentence_id: "s1",
      seed_from: 101,
      seed_to: 102,
      retry_index: 2,
      resolved: true,
    });

    // Exhausting max 2 retries fails closed
    await expect(
      resolveSentenceEdgeClips(
        [
          {
            sentence_id: "s_bad",
            text: "Kesilen cümle.",
            seed: 50,
            onset_25ms_rel_db: -15.0,
            offset_25ms_rel_db: -32.0,
            retries: [
              { seed: 51, onset_25ms_rel_db: -17.0, offset_25ms_rel_db: -32.0 },
              { seed: 52, onset_25ms_rel_db: -19.0, offset_25ms_rel_db: -32.0 },
            ],
          },
        ],
        { edgeClipRelDb: -24, maxResynthRetries: 2 },
      ),
    ).rejects.toThrow(/resynth|clipped|max 2 retries/i);
  });

  it("enforces placed-sentence 60 ms edges <= -30 dB, EBU R128 -14 +/- 1 LUFS / <= -1.5 dBTP, and STT full scripted word match", () => {
    const passReport = evaluateFinalAudioQa(
      {
        dialogue_timeline: {
          clip_check: {
            sentences: [
              { sentence_id: "s1", onset_60ms_rel_db: -33.2, offset_60ms_rel_db: -34.1 },
              { sentence_id: "s2", onset_60ms_rel_db: -31.5, offset_60ms_rel_db: -32.0 },
            ],
          },
        },
        loudness: { integrated_lufs: -14.2, true_peak_dbtp: -1.7 },
        stt_transcript: "Elektrikli araç satışları Avrupa pazarında yüzde yirmi arttı.",
      },
      {
        scriptedText: "Elektrikli araç satışları Avrupa pazarında yüzde yirmi arttı.",
        placedEdgeRelDb: -30,
      },
    );
    expect(passReport.passed).toBe(true);
    expect(passReport.clipCheck.every((c: { passed: boolean }) => c.passed)).toBe(true);
    expect(passReport.missingWords).toEqual([]);

    // 1. Fails on placed edge within 30 dB
    expect(() =>
      evaluateFinalAudioQa(
        {
          dialogue_timeline: {
            clip_check: {
              sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -22.0, offset_60ms_rel_db: -33.0 }],
            },
          },
          loudness: { integrated_lufs: -14.0, true_peak_dbtp: -1.6 },
          stt_transcript: "Elektrikli araç.",
        },
        { scriptedText: "Elektrikli araç.", placedEdgeRelDb: -30 },
      ),
    ).toThrow(/-30 dB|placed|edge/i);

    // 2. Fails on out-of-range LUFS (-11.5) or true peak (-0.8)
    expect(() =>
      evaluateFinalAudioQa(
        {
          placed_sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -33.0, offset_60ms_rel_db: -34.0 }],
          loudness: { integrated_lufs: -11.5, true_peak_dbtp: -1.6 },
          stt_transcript: "Elektrikli araç.",
        },
        { scriptedText: "Elektrikli araç.", placedEdgeRelDb: -30 },
      ),
    ).toThrow(/LUFS|-14/i);

    expect(() =>
      evaluateFinalAudioQa(
        {
          placed_sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -33.0, offset_60ms_rel_db: -34.0 }],
          loudness: { integrated_lufs: -14.0, true_peak_dbtp: -0.8 },
          stt_transcript: "Elektrikli araç.",
        },
        { scriptedText: "Elektrikli araç.", placedEdgeRelDb: -30 },
      ),
    ).toThrow(/true peak|-1\.5 dBTP/i);

    // 3. Fails when speech-to-text drops a scripted word
    expect(() =>
      evaluateFinalAudioQa(
        {
          placed_sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -33.0, offset_60ms_rel_db: -34.0 }],
          loudness: { integrated_lufs: -14.1, true_peak_dbtp: -1.8 },
          stt_transcript: "Elektrikli satışları arttı.",
        },
        { scriptedText: "Elektrikli araç satışları arttı.", placedEdgeRelDb: -30 },
      ),
    ).toThrow(/missing scripted word|speech-to-text|araç/i);
  });

  it("integrates MediaPipelineService & HttpMediaStageWorker: forwards audioQaPlan, resolves clipped onset, and verifies final mp4 loudness", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-104-svc-"));
    tempDirs.push(dir);

    const seenPayloads: Array<{ stage: string; body: Record<string, unknown> }> = [];
    let simulateBadFinalMp4 = false;

    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
        const stage = (req.url || "").replace(/^\/stages\//, "");
        seenPayloads.push({ stage, body: parsed });

        let output: Record<string, unknown> = { ok: true };
        if (stage === "script_dialogue") {
          output = {
            script_text: "Yeni düzenleme hızlı şarj ağını büyütüyor.",
          };
        } else if (stage === "audio_qa") {
          output = {
            raw_sentences: [
              {
                sentence_id: "s1",
                text: "Yeni düzenleme hızlı şarj ağını büyütüyor.",
                seed: 10,
                onset_25ms_rel_db: -19.2,
                offset_25ms_rel_db: -33.5,
                retries: [{ seed: 11, onset_25ms_rel_db: -31.0, offset_25ms_rel_db: -34.0 }],
              },
            ],
            dialogue_timeline: {
              clip_check: {
                sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -32.4, offset_60ms_rel_db: -33.1 }],
              },
            },
            loudness: { integrated_lufs: -14.0, true_peak_dbtp: -1.6 },
            stt_transcript: "Yeni düzenleme hızlı şarj ağını büyütüyor.",
          };
        } else if (stage === "render_9x16") {
          output = {
            output_path: "/tmp/den-104-final.mp4",
            final_mp4_audio_qa: {
              placed_sentences: [{ sentence_id: "s1", onset_60ms_rel_db: -32.4, offset_60ms_rel_db: -33.1 }],
              loudness: {
                integrated_lufs: simulateBadFinalMp4 ? -11.0 : -14.1,
                true_peak_dbtp: -1.7,
              },
              stt_transcript: "Yeni düzenleme hızlı şarj ağını büyütüyor.",
            },
          };
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const store = new FileMediaRunStore(path.join(dir, "runs"));
      const worker = new HttpMediaStageWorker({ baseUrl, timeoutMs: 5000 });
      const service = new MediaPipelineService(store, worker);
      const settings = resolveMediaPipelineSettingsFromEnv({});

      const okRun = await service.start({
        trigger: "api",
        seed: "den-104-ok",
        workDir: dir,
        settings,
      });

      expect(okRun.status).toBe("awaiting_approval");
      const audioQaPayload = seenPayloads.find((p) => p.stage === "audio_qa")?.body;
      expect(audioQaPayload?.audioQaPlan).toMatchObject({
        edgeClipRelDb: -24,
        placedEdgeRelDb: -30,
        maxAtempo: 1.03,
      });

      const audioQaStage = okRun.stages.find((s) => s.name === "audio_qa");
      expect(audioQaStage?.status).toBe("success");
      const report = audioQaStage?.output?.audio_qa_report as {
        clip_events: Array<{ resolved: boolean }>;
        passed: boolean;
      };
      expect(report.passed).toBe(true);
      expect(report.clip_events).toHaveLength(1);
      expect(report.clip_events[0].resolved).toBe(true);

      // Final mp4 loudness drift fails render_9x16 stage
      simulateBadFinalMp4 = true;
      const failRun = await service.start({
        trigger: "api",
        seed: "den-104-bad-mp4",
        workDir: dir,
        settings,
      });
      expect(failRun.status).toBe("failed");
      expect(failRun.stages.find((s) => s.name === "render_9x16")?.error).toMatch(/LUFS|-14/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
