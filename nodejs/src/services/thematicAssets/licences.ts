import type { ReusableLicenceCode, StoredThematicAsset, ThematicAssetCandidate } from "./types.js";

const DISALLOWED_PATTERNS = [
  /\bnc\b/,
  /-nc\b/,
  /\bnc-/,
  /\bnd\b/,
  /-nd\b/,
  /\bnd-/,
  /non-?commercial/,
  /no-?derivatives?/,
  /all\s+rights\s+reserved/,
  /proprietary/,
  /copyright/,
];

export function classifyAssetLicence(rawLicence: string): ReusableLicenceCode | null {
  const normalized = String(rawLicence || "")
    .trim()
    .toLowerCase()
    .replaceAll("_", "-");
  if (!normalized) return null;

  for (const blocked of DISALLOWED_PATTERNS) {
    if (blocked.test(normalized)) {
      return null;
    }
  }

  if (/\bcc0\b/.test(normalized) || normalized.startsWith("cc-0")) {
    return "cc0";
  }
  if (
    /\bpublic\s+domain\b/.test(normalized)
    || normalized === "pd"
    || /^pd[-/\s]/.test(normalized)
    || /\bcc-?pd\b/.test(normalized)
  ) {
    return "pd";
  }
  if (/\bcc[-\s]+by[-\s]+sa\b/.test(normalized)) {
    return "cc-by-sa";
  }
  if (/\bcc[-\s]+by\b/.test(normalized)) {
    return "cc-by";
  }
  return null;
}

export function isReusableLicence(rawLicence: string): boolean {
  return classifyAssetLicence(rawLicence) !== null;
}

export function evaluateCandidateEligibility(
  candidate: ThematicAssetCandidate,
  titleBlocklist: string[],
): { ok: true; licenceCode: ReusableLicenceCode } | { ok: false; reason: string } {
  const licenceCode = classifyAssetLicence(candidate.licence);
  if (!licenceCode) {
    return { ok: false, reason: `non_reusable_licence:${candidate.licence || "unknown"}` };
  }
  const titleLower = String(candidate.title || "").trim().toLowerCase();
  if (!titleLower) {
    return { ok: false, reason: "empty_title" };
  }
  for (const blockedTerm of titleBlocklist) {
    const clean = blockedTerm.trim().toLowerCase();
    if (clean && titleLower.includes(clean)) {
      return { ok: false, reason: `blocked_title_term:${clean}` };
    }
  }
  if (!candidate.downloadUrl || !/^https?:\/\//i.test(candidate.downloadUrl)) {
    return { ok: false, reason: "invalid_download_url" };
  }
  return { ok: true, licenceCode };
}

export function formatCreditsFile(assets: StoredThematicAsset[]): string {
  return assets
    .map((asset) => {
      const credit = asset.attribution || `${asset.author} (${asset.licence})`;
      return `[${asset.theme}] ${credit} — ${asset.sourceUrl} (${asset.licence})`;
    })
    .join("\n");
}
