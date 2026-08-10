export const X_OAUTH_CLIENT_ID_KEY = "TWITTER_OAUTH2_CLIENT_ID";

export function validateXOAuthClientIdDraft(value) {
  const normalized = String(value ?? "").trim();
  const invalidPositions = Array.from(normalized).flatMap((character, index) => (
    /^[\x21-\x7e]$/.test(character) ? [] : [index + 1]
  ));

  if (!normalized) {
    return {
      valid: false,
      normalized,
      invalidPositions,
      message: "Paste the exact Client ID from X Developer Console.",
    };
  }
  if (normalized.length > 512) {
    return {
      valid: false,
      normalized,
      invalidPositions,
      message: "Client ID exceeds the 512-character safety limit.",
    };
  }
  if (!/^[\x21-\x7e]{1,512}$/.test(normalized)) {
    const positionLabel = invalidPositions.slice(0, 8).join(", ");
    const overflow = invalidPositions.length > 8 ? ", ..." : "";
    return {
      valid: false,
      normalized,
      invalidPositions,
      message: `${invalidPositions.length} non-ASCII character${invalidPositions.length === 1 ? "" : "s"} at positions ${positionLabel}${overflow}. Paste the value directly from X Developer Console, not from a screenshot or PDF. Automatic replacement is disabled.`,
    };
  }
  return {
    valid: true,
    normalized,
    invalidPositions: [],
    message: "Client ID format is ready to save.",
  };
}
