import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ENVELOPE_VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

export function runtimeSecretMasterKey(raw: string): Buffer {
  const normalized = String(raw || "").trim();
  if (!normalized) throw new Error("runtime secret master key is required");
  return createHash("sha256").update(normalized).digest();
}

export function resolveRuntimeSecretMasterKey(required: true): Buffer;
export function resolveRuntimeSecretMasterKey(required: false): Buffer | null;
export function resolveRuntimeSecretMasterKey(required: boolean): Buffer | null {
  const raw = String(process.env.RUNTIME_SECRETS_MASTER_KEY ?? "").trim();
  if (raw) return runtimeSecretMasterKey(raw);
  if (required) {
    throw new Error(
      "RUNTIME_SECRETS_MASTER_KEY is required for DB-backed secret storage. "
      + "Set it as an environment variable (not in .env files).",
    );
  }
  return null;
}

export function encryptRuntimeSecret(plainText: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  return [
    ENVELOPE_VERSION,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}

export function decryptRuntimeSecret(payload: string, key: Buffer): string {
  const [version, ivB64, authTagB64, encryptedB64] = String(payload || "").split(".");
  if (!version || !ivB64 || !authTagB64 || !encryptedB64 || version !== ENVELOPE_VERSION) {
    throw new Error("invalid runtime secret envelope");
  }
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(authTagB64, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedB64, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
