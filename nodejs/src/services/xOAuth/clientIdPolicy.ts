const MAX_X_OAUTH_CLIENT_ID_LENGTH = 512;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

export function normalizeXOAuthClientId(value: unknown): string {
  return String(value ?? "").trim();
}

export function isValidXOAuthClientId(value: unknown): boolean {
  const clientId = normalizeXOAuthClientId(value);
  return clientId.length > 0
    && clientId.length <= MAX_X_OAUTH_CLIENT_ID_LENGTH
    && VISIBLE_ASCII.test(clientId);
}
