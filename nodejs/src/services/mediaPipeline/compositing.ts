import { formatCreditsFile, type StoredThematicAsset, type ThematicAssetManifest } from "../thematicAssets/index.js";
import type { MediaPipelineSettings } from "./types.js";
import type { BackgroundPreferMode, SafeZoneInsets, VideoProfileName } from "./config.js";

/** Default 9:16 Shorts safe-zone insets (L120 R192 T240 B470 px on 1080x1920). */
export const DEFAULT_SHORTS_SAFE_ZONE: SafeZoneInsets = {
  left: 120,
  right: 192,
  top: 240,
  bottom: 470,
};

export interface SafeZoneRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CompositingOverlayKind = "caption" | "headline" | "credit" | "speaker_label" | "source_line";

export interface CompositingOverlay {
  kind: CompositingOverlayKind;
  text: string;
  box: BoundingBox;
}

export interface KenBurnsParams {
  zoomStart: number;
  zoomEnd: number;
  pan: string;
}

export type BackgroundMotionEffect =
  | { type: "native_video" }
  | { type: "ken_burns"; zoomStart: number; zoomEnd: number; pan: string };

export interface SelectedThemeBackground {
  asset: StoredThematicAsset;
  objectKey: string;
  mediaType: "video" | "image";
  motionEffect: BackgroundMotionEffect;
}

export interface StoryCompositingSegmentInput {
  id: string;
  theme: string;
  startS: number;
  endS: number;
  caption: string;
  speaker?: string;
}

export interface CompositingSegmentPlan {
  id: string;
  theme: string;
  startS: number;
  endS: number;
  caption: string;
  speaker?: string;
  background: SelectedThemeBackground;
}

export interface RenditionSpec {
  profile: VideoProfileName;
  width: number;
  height: number;
  fps: number;
  hardCapS: number;
  stripMetadata: boolean;
  darkenOverlay: number;
  safeZone: SafeZoneRect;
  overlays: CompositingOverlay[];
}

export interface ShortCompositingInput {
  manifest?: ThematicAssetManifest;
  headline: string;
  speakerLabel: string;
  sourceLine: string;
  segments: StoryCompositingSegmentInput[];
  customOverlays?: CompositingOverlay[];
}

export interface BuildShortCompositingInput extends ShortCompositingInput {
  settings: MediaPipelineSettings;
  manifest: ThematicAssetManifest;
}

export interface ShortCompositingPlan {
  totalDurationS: number;
  primaryRendition: RenditionSpec;
  xRendition: RenditionSpec;
  segments: CompositingSegmentPlan[];
  usedAssets: StoredThematicAsset[];
  creditsText: string;
  sourceLineWithCredits: string;
  publishReplyCredits: string;
}

export type BackgroundCompositingErrorCode =
  | "background_compositing_invalid"
  | "safe_zone_violation"
  | "missing_theme_asset";

/** Domain error raised when compositing inputs, theme assets, or safe-zone bounds fail validation. */
export class BackgroundCompositingError extends Error {
  readonly statusCode = 400;
  readonly code: BackgroundCompositingErrorCode;

  constructor(code: BackgroundCompositingErrorCode, message: string) {
    super(message);
    this.name = "BackgroundCompositingError";
    this.code = code;
  }
}

const DEFAULT_KEN_BURNS: KenBurnsParams = {
  zoomStart: 1.0,
  zoomEnd: 1.12,
  pan: "center",
};

function readNormalizedTheme(rawTheme: string): string {
  const clean = String(rawTheme || "").trim().toLowerCase();
  if (!clean) {
    throw new BackgroundCompositingError("background_compositing_invalid", "Segment theme must be non-empty");
  }
  return clean;
}

/** Computes the drawable safe-zone rectangle from frame dimensions and safe-zone margin insets. */
export function computeSafeZoneRect(width: number, height: number, insets: SafeZoneInsets): SafeZoneRect {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new BackgroundCompositingError("background_compositing_invalid", "Render dimensions must be positive");
  }
  const minX = insets.left;
  const maxX = width - insets.right;
  const minY = insets.top;
  const maxY = height - insets.bottom;
  if (minX < 0 || insets.right < 0 || minY < 0 || insets.bottom < 0 || maxX <= minX || maxY <= minY) {
    throw new BackgroundCompositingError(
      "safe_zone_violation",
      `Safe-zone margins leave no drawable region on ${width}x${height}`,
    );
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

/** Proportionally maps safe-zone insets from a primary frame onto a derived rendition. */
export function scaleSafeZoneInsets(
  insets: SafeZoneInsets,
  targetWidth: number,
  targetHeight: number,
  baseWidth = 1080,
  baseHeight = 1920,
): SafeZoneInsets {
  const xRatio = targetWidth / baseWidth;
  const yRatio = targetHeight / baseHeight;
  return {
    left: Math.round(insets.left * xRatio),
    right: Math.round(insets.right * xRatio),
    top: Math.round(insets.top * yRatio),
    bottom: Math.round(insets.bottom * yRatio),
  };
}

/** Asserts every caption, headline, speaker label, credit, or source line bounding box stays inside the safe zone. */
export function assertOverlayBoxesInsideSafeZone(overlays: CompositingOverlay[], rect: SafeZoneRect): void {
  for (const overlay of overlays) {
    const { x, y, width, height } = overlay.box;
    if (
      !Number.isFinite(x)
      || !Number.isFinite(y)
      || !Number.isFinite(width)
      || !Number.isFinite(height)
      || width <= 0
      || height <= 0
    ) {
      throw new BackgroundCompositingError(
        "safe_zone_violation",
        `Safe-zone check failed: ${overlay.kind} has invalid bounding box dimensions`,
      );
    }
    const rightEdge = x + width;
    const bottomEdge = y + height;
    if (x < rect.minX || rightEdge > rect.maxX || y < rect.minY || bottomEdge > rect.maxY) {
      throw new BackgroundCompositingError(
        "safe_zone_violation",
        `Safe-zone violation for ${overlay.kind} box (${x},${y},${width}x${height}) outside [${rect.minX}..${rect.maxX}, ${rect.minY}..${rect.maxY}]`,
      );
    }
  }
}

/** Selects one asset strictly from `theme`, preferring configured media type with Ken Burns fallback for images. */
export function selectThemeBackground(
  theme: string,
  assets: StoredThematicAsset[],
  options: { prefer?: BackgroundPreferMode; kenBurns?: Partial<KenBurnsParams> } = {},
): SelectedThemeBackground {
  const normalizedTheme = readNormalizedTheme(theme);
  const matching = assets
    .filter((asset) => String(asset.theme || "").trim().toLowerCase() === normalizedTheme)
    .sort((a, b) => a.objectKey.localeCompare(b.objectKey));

  if (matching.length === 0) {
    throw new BackgroundCompositingError(
      "missing_theme_asset",
      `No thematic asset available for theme '${normalizedTheme}'`,
    );
  }

  const prefer = options.prefer ?? "video";
  const preferredMediaType = prefer === "photo" ? "image" : "video";
  const chosen = matching.find((asset) => asset.mediaType === preferredMediaType) ?? matching[0];
  const kenBurns: KenBurnsParams = {
    zoomStart: options.kenBurns?.zoomStart ?? DEFAULT_KEN_BURNS.zoomStart,
    zoomEnd: options.kenBurns?.zoomEnd ?? DEFAULT_KEN_BURNS.zoomEnd,
    pan: options.kenBurns?.pan ?? DEFAULT_KEN_BURNS.pan,
  };

  return {
    asset: chosen,
    objectKey: chosen.objectKey,
    mediaType: chosen.mediaType,
    motionEffect:
      chosen.mediaType === "video"
        ? { type: "native_video" }
        : { type: "ken_burns", zoomStart: kenBurns.zoomStart, zoomEnd: kenBurns.zoomEnd, pan: kenBurns.pan },
  };
}

function buildDefaultSafeZoneOverlays(params: {
  headline: string;
  speakerLabel: string;
  sourceLineWithCredits: string;
  segments: StoryCompositingSegmentInput[];
  safeZone: SafeZoneRect;
}): CompositingOverlay[] {
  const { safeZone } = params;
  const overlays: CompositingOverlay[] = [
    {
      kind: "headline",
      text: params.headline,
      box: { x: safeZone.minX, y: safeZone.minY, width: safeZone.width, height: 110 },
    },
    {
      kind: "speaker_label",
      text: params.speakerLabel,
      box: { x: safeZone.minX, y: safeZone.minY + 124, width: Math.min(480, safeZone.width), height: 48 },
    },
    {
      kind: "source_line",
      text: params.sourceLineWithCredits,
      box: { x: safeZone.minX, y: safeZone.maxY - 64, width: safeZone.width, height: 64 },
    },
  ];
  const captionTop = Math.max(safeZone.minY + 200, safeZone.maxY - 220);
  for (const segment of params.segments) {
    overlays.push({
      kind: "caption",
      text: segment.caption,
      box: { x: safeZone.minX, y: captionTop, width: safeZone.width, height: 130 },
    });
  }
  return overlays;
}

function scaleOverlaysForRendition(
  overlays: CompositingOverlay[],
  primaryWidth: number,
  primaryHeight: number,
  targetWidth: number,
  targetHeight: number,
): CompositingOverlay[] {
  const xRatio = targetWidth / primaryWidth;
  const yRatio = targetHeight / primaryHeight;
  return overlays.map((overlay) => ({
    kind: overlay.kind,
    text: overlay.text,
    box: {
      x: Math.round(overlay.box.x * xRatio),
      y: Math.round(overlay.box.y * yRatio),
      width: Math.max(1, Math.floor(overlay.box.width * xRatio)),
      height: Math.max(1, Math.floor(overlay.box.height * yRatio)),
    },
  }));
}

function buildSourceAndReplyCredits(sourceLine: string, usedAssets: StoredThematicAsset[]): {
  creditsText: string;
  sourceLineWithCredits: string;
  publishReplyCredits: string;
} {
  const creditsText = formatCreditsFile(usedAssets);
  const compactAuthors = usedAssets
    .map((asset) => `${asset.theme}: ${asset.author} (${asset.licence})`)
    .join(" | ");
  const cleanSource = String(sourceLine || "").trim() || "Kaynak: DEN";
  const sourceLineWithCredits = compactAuthors
    ? `${cleanSource} • Görseller: ${compactAuthors}`
    : cleanSource;
  const replyLines = usedAssets.map(
    (asset) => `- [${asset.theme}] ${asset.attribution || asset.author} (${asset.licence}) ${asset.sourceUrl}`,
  );
  const publishReplyCredits = `Kaynakça & Görsel Lisansları:\n${replyLines.join("\n")}`;
  return { creditsText, sourceLineWithCredits, publishReplyCredits };
}

/** Builds and safe-zone validates the 1080x1920 Shorts + derived 720x1280 X compositing plan. */
export function buildShortCompositingPlan(input: BuildShortCompositingInput): ShortCompositingPlan {
  if (!Array.isArray(input.segments) || input.segments.length === 0) {
    throw new BackgroundCompositingError("background_compositing_invalid", "At least one story segment is required");
  }

  const vp = input.settings.domains?.media?.screens?.config?.features?.video_profile as Record<string, unknown> | undefined;
  const bg = input.settings.domains?.media?.screens?.config?.features?.background as Record<string, unknown> | undefined;
  const primaryWidth = Number(vp?.width ?? 1080);
  const primaryHeight = Number(vp?.height ?? 1920);
  const fps = Number(vp?.fps ?? 30);
  const hardCapS = Number(vp?.hard_cap_s ?? 45);
  const stripMetadata = Boolean(vp?.strip_metadata ?? true);
  const activeProfile = String(vp?.active ?? "shorts_9x16") as VideoProfileName;
  const prefer = (bg?.prefer === "photo" ? "photo" : "video") as BackgroundPreferMode;
  const darkenOverlay = typeof bg?.darken === "number" ? bg.darken : 0.55;
  const kbRaw = (bg?.ken_burns as Record<string, unknown> | undefined) ?? {};
  const kenBurns: KenBurnsParams = {
    zoomStart: typeof kbRaw.zoom_start === "number" ? kbRaw.zoom_start : DEFAULT_KEN_BURNS.zoomStart,
    zoomEnd: typeof kbRaw.zoom_end === "number" ? kbRaw.zoom_end : DEFAULT_KEN_BURNS.zoomEnd,
    pan: typeof kbRaw.pan === "string" && kbRaw.pan.trim() ? kbRaw.pan : DEFAULT_KEN_BURNS.pan,
  };
  const safeZoneRaw = (bg?.safe_zone as SafeZoneInsets | undefined) ?? DEFAULT_SHORTS_SAFE_ZONE;

  let totalDurationS = 0;
  let prevEndS = 0;
  const segments: CompositingSegmentPlan[] = [];
  const usedByKey = new Map<string, StoredThematicAsset>();

  for (const seg of input.segments) {
    if (!Number.isFinite(seg.startS) || !Number.isFinite(seg.endS) || seg.startS < prevEndS || seg.endS <= seg.startS) {
      throw new BackgroundCompositingError(
        "background_compositing_invalid",
        `Segment '${seg.id}' has invalid timing [${seg.startS}, ${seg.endS}]`,
      );
    }
    prevEndS = seg.endS;
    totalDurationS = Math.max(totalDurationS, seg.endS);
    const background = selectThemeBackground(seg.theme, input.manifest.assets, { prefer, kenBurns });
    usedByKey.set(background.objectKey, background.asset);
    segments.push({
      id: seg.id,
      theme: readNormalizedTheme(seg.theme),
      startS: seg.startS,
      endS: seg.endS,
      caption: seg.caption,
      ...(seg.speaker ? { speaker: seg.speaker } : {}),
      background,
    });
  }

  if (totalDurationS > hardCapS) {
    throw new BackgroundCompositingError(
      "background_compositing_invalid",
      `Short duration ${totalDurationS}s exceeds configured video_profile.hard_cap_s (${hardCapS}s)`,
    );
  }

  const usedAssets = [...usedByKey.values()];
  const { creditsText, sourceLineWithCredits, publishReplyCredits } = buildSourceAndReplyCredits(
    input.sourceLine,
    usedAssets,
  );

  const primarySafeZone = computeSafeZoneRect(primaryWidth, primaryHeight, safeZoneRaw);
  const primaryOverlays = [
    ...buildDefaultSafeZoneOverlays({
      headline: input.headline,
      speakerLabel: input.speakerLabel,
      sourceLineWithCredits,
      segments,
      safeZone: primarySafeZone,
    }),
    ...(input.customOverlays ?? []),
  ];
  assertOverlayBoxesInsideSafeZone(primaryOverlays, primarySafeZone);

  const xWidth = 720;
  const xHeight = 1280;
  const xInsets = scaleSafeZoneInsets(safeZoneRaw, xWidth, xHeight, primaryWidth, primaryHeight);
  const xSafeZone = computeSafeZoneRect(xWidth, xHeight, xInsets);
  const xOverlays = scaleOverlaysForRendition(primaryOverlays, primaryWidth, primaryHeight, xWidth, xHeight);
  assertOverlayBoxesInsideSafeZone(xOverlays, xSafeZone);

  return {
    totalDurationS,
    primaryRendition: {
      profile: activeProfile,
      width: primaryWidth,
      height: primaryHeight,
      fps,
      hardCapS,
      stripMetadata,
      darkenOverlay,
      safeZone: primarySafeZone,
      overlays: primaryOverlays,
    },
    xRendition: {
      profile: "x_portrait_720x1280",
      width: xWidth,
      height: xHeight,
      fps,
      hardCapS,
      stripMetadata,
      darkenOverlay,
      safeZone: xSafeZone,
      overlays: xOverlays,
    },
    segments,
    usedAssets,
    creditsText,
    sourceLineWithCredits,
    publishReplyCredits,
  };
}
