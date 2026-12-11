import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type {
  SealedEnvelope,
  SecretsBackendPort,
  SocialVaultAuditRecord,
} from "../../services/socialVault/ports.js";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

function deriveKey(raw: string): Buffer {
  const normalized = String(raw || "").trim();
  if (!normalized) {
    throw new Error("vault encryption key material is required");
  }
  return createHash("sha256").update(normalized, "utf8").digest();
}

export interface EnvelopeVaultCryptoOptions {
  primaryKekRaw: string;
  primaryKekVersion?: string;
  previousKeks?: Record<string, string>;
}

export class EnvelopeVaultCrypto {
  private readonly primaryKekVersion: string;
  private readonly keks = new Map<string, Buffer>();

  constructor(options: EnvelopeVaultCryptoOptions) {
    this.primaryKekVersion = String(options.primaryKekVersion || "kek_v1").trim() || "kek_v1";
    this.keks.set(this.primaryKekVersion, deriveKey(options.primaryKekRaw));
    if (options.previousKeks) {
      for (const [ver, raw] of Object.entries(options.previousKeks)) {
        if (ver && String(raw || "").trim()) {
          this.keks.set(ver, deriveKey(raw));
        }
      }
    }
  }

  seal(plaintext: string, aadContext: string): SealedEnvelope {
    const kek = this.keks.get(this.primaryKekVersion);
    if (!kek) throw new Error(`missing KEK version ${this.primaryKekVersion}`);

    const dek = randomBytes(32);
    const dekKeyId = `dek_${randomUUID()}`;
    try {
      const wrappedIv = randomBytes(IV_BYTES);
      const wrapCipher = createCipheriv(ALGORITHM, kek, wrappedIv);
      wrapCipher.setAAD(Buffer.from(`${aadContext}:${this.primaryKekVersion}:${dekKeyId}`, "utf8"));
      const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
      const wrappedTag = wrapCipher.getAuthTag();

      const dataIv = randomBytes(IV_BYTES);
      const dataCipher = createCipheriv(ALGORITHM, dek, dataIv);
      dataCipher.setAAD(Buffer.from(aadContext, "utf8"));
      const ciphertext = Buffer.concat([
        dataCipher.update(plaintext, "utf8"),
        dataCipher.final(),
      ]);
      const authTag = dataCipher.getAuthTag();

      return {
        version: "v1",
        algorithm: ALGORITHM,
        dekKeyId,
        kekVersion: this.primaryKekVersion,
        wrappedDekB64: wrappedDek.toString("base64url"),
        wrappedDekIvB64: wrappedIv.toString("base64url"),
        wrappedDekTagB64: wrappedTag.toString("base64url"),
        ivB64: dataIv.toString("base64url"),
        authTagB64: authTag.toString("base64url"),
        ciphertextB64: ciphertext.toString("base64url"),
      };
    } finally {
      dek.fill(0);
    }
  }

  open(envelope: SealedEnvelope, aadContext: string): string {
    if (!envelope || envelope.version !== "v1" || envelope.algorithm !== ALGORITHM) {
      throw new Error("invalid sealed vault envelope");
    }
    const kek = this.keks.get(envelope.kekVersion);
    if (!kek) {
      throw new Error(`unknown KEK version: ${envelope.kekVersion}`);
    }

    const unwrapDecipher = createDecipheriv(
      ALGORITHM,
      kek,
      Buffer.from(envelope.wrappedDekIvB64, "base64url"),
    );
    unwrapDecipher.setAAD(
      Buffer.from(`${aadContext}:${envelope.kekVersion}:${envelope.dekKeyId}`, "utf8"),
    );
    unwrapDecipher.setAuthTag(Buffer.from(envelope.wrappedDekTagB64, "base64url"));
    const dek = Buffer.concat([
      unwrapDecipher.update(Buffer.from(envelope.wrappedDekB64, "base64url")),
      unwrapDecipher.final(),
    ]);

    try {
      const dataDecipher = createDecipheriv(
        ALGORITHM,
        dek,
        Buffer.from(envelope.ivB64, "base64url"),
      );
      dataDecipher.setAAD(Buffer.from(aadContext, "utf8"));
      dataDecipher.setAuthTag(Buffer.from(envelope.authTagB64, "base64url"));
      return Buffer.concat([
        dataDecipher.update(Buffer.from(envelope.ciphertextB64, "base64url")),
        dataDecipher.final(),
      ]).toString("utf8");
    } finally {
      dek.fill(0);
    }
  }

  canonicalAuditPayload(
    record: Pick<
      SocialVaultAuditRecord,
      | "auditId"
      | "seq"
      | "prevEntrySha256"
      | "occurredAt"
      | "actorOpId"
      | "actorAuthMethod"
      | "action"
      | "provider"
      | "connectionId"
      | "credentialId"
      | "tokenVersion"
      | "outcome"
      | "reasonCode"
      | "correlationId"
    >,
  ): string {
    return JSON.stringify({
      auditId: record.auditId,
      seq: record.seq,
      prevEntrySha256: record.prevEntrySha256,
      occurredAt: record.occurredAt.toISOString(),
      actorOpId: record.actorOpId,
      actorAuthMethod: record.actorAuthMethod,
      action: record.action,
      provider: record.provider,
      connectionId: record.connectionId,
      credentialId: record.credentialId,
      tokenVersion: record.tokenVersion,
      outcome: record.outcome,
      reasonCode: record.reasonCode,
      correlationId: record.correlationId,
    });
  }

  signAuditRecord(
    record: Omit<SocialVaultAuditRecord, "entrySha256" | "hmacSha256">,
    hmacKey: string,
  ): SocialVaultAuditRecord {
    const canonical = this.canonicalAuditPayload(record);
    const entrySha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
    const hmacSha256 = createHmac("sha256", deriveKey(hmacKey))
      .update(entrySha256, "utf8")
      .digest("hex");
    return {
      ...record,
      entrySha256,
      hmacSha256,
    };
  }
}

export interface OpenBaoTransitBackendOptions {
  addr: string;
  token: string;
  mountPath?: string;
  fetchImpl?: typeof fetch;
}

export class OpenBaoTransitBackend implements SecretsBackendPort {
  readonly kind = "openbao" as const;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly mountPath: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenBaoTransitBackendOptions) {
    this.baseUrl = String(options.addr || "").replace(/\/+$/, "");
    this.token = String(options.token || "").trim();
    this.mountPath = String(options.mountPath || "v1/secret/data").replace(/^\/+|\/+$/g, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!this.baseUrl || !this.token) {
      throw new Error("OPENBAO_ADDR and OPENBAO_TOKEN are required when VAULT_BACKEND=openbao");
    }
  }

  private slotPath(slotRef: string): string {
    const normalized = slotRef.replace(/^vault:\/\//, "").replace(/[^a-zA-Z0-9/_-]+/g, "_");
    return `${this.baseUrl}/${this.mountPath}/${normalized}`;
  }

  async putSecret(
    slotRef: string,
    plaintextJson: string,
    aadContext: string,
  ): Promise<{ slotRef: string; dekKeyId: string; kekVersion: string }> {
    const response = await this.fetchImpl(this.slotPath(slotRef), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Vault-Token": this.token,
      },
      body: JSON.stringify({ data: { value: plaintextJson, aad: aadContext } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`OpenBao write failed (${response.status})`);
    }
    return { slotRef, dekKeyId: "openbao-managed", kekVersion: "openbao-v1" };
  }

  async getSecret(slotRef: string, aadContext: string): Promise<string | null> {
    const response = await this.fetchImpl(this.slotPath(slotRef), {
      method: "GET",
      headers: {
        "X-Vault-Token": this.token,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`OpenBao read failed (${response.status})`);
    }
    const payload = (await response.json()) as { data?: { data?: { value?: string; aad?: string } } };
    const storedAad = payload?.data?.data?.aad;
    if (typeof storedAad === "string" && storedAad !== aadContext) {
      throw new Error("OpenBao AAD context mismatch");
    }
    return payload?.data?.data?.value ?? null;
  }

  async shredSecret(slotRef: string): Promise<void> {
    const response = await this.fetchImpl(this.slotPath(slotRef), {
      method: "DELETE",
      headers: {
        "X-Vault-Token": this.token,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`OpenBao delete failed (${response.status})`);
    }
  }
}

export function resolveVaultCryptoFromEnv(required: true): EnvelopeVaultCrypto;
export function resolveVaultCryptoFromEnv(required: false): EnvelopeVaultCrypto | null;
export function resolveVaultCryptoFromEnv(required: boolean): EnvelopeVaultCrypto | null {
  const primary = String(
    process.env.DEN_VAULT_KEK_PRIMARY || process.env.RUNTIME_SECRETS_MASTER_KEY || "",
  ).trim();
  if (!primary) {
    if (required) {
      throw new Error(
        "DEN_VAULT_KEK_PRIMARY (or RUNTIME_SECRETS_MASTER_KEY) must be set via environment",
      );
    }
    return null;
  }
  const previousRaw = String(process.env.DEN_VAULT_KEK_PREVIOUS || "").trim();
  let previousKeks: Record<string, string> | undefined;
  if (previousRaw) {
    if (previousRaw.startsWith("{")) {
      previousKeks = JSON.parse(previousRaw) as Record<string, string>;
    } else if (previousRaw.includes("=")) {
      previousKeks = {};
      for (const pair of previousRaw.split(",")) {
        const idx = pair.indexOf("=");
        if (idx > 0) {
          const ver = pair.slice(0, idx).trim();
          const val = pair.slice(idx + 1).trim();
          if (ver && val) previousKeks[ver] = val;
        }
      }
    } else {
      const prevVersion = String(process.env.DEN_VAULT_KEK_PREVIOUS_VERSION || "kek_v1").trim() || "kek_v1";
      previousKeks = { [prevVersion]: previousRaw };
    }
  }
  return new EnvelopeVaultCrypto({
    primaryKekRaw: primary,
    primaryKekVersion: String(process.env.DEN_VAULT_KEK_VERSION || "kek_v2"),
    previousKeks,
  });
}

let testProcessAuditHmacFallback: string | null = null;

export function resolveVaultAuditHmacKeyFromEnv(): string {
  const raw = String(
    process.env.DEN_VAULT_AUDIT_HMAC_KEY
      || process.env.DEN_VAULT_KEK_PRIMARY
      || process.env.RUNTIME_SECRETS_MASTER_KEY
      || "",
  ).trim();
  if (raw) {
    return raw;
  }
  const nodeEnv = String(process.env.NODE_ENV || "").trim().toLowerCase();
  if (nodeEnv === "test") {
    if (!testProcessAuditHmacFallback) {
      testProcessAuditHmacFallback = randomBytes(32).toString("hex");
    }
    return testProcessAuditHmacFallback;
  }
  throw new Error(
    "DEN_VAULT_AUDIT_HMAC_KEY (or DEN_VAULT_KEK_PRIMARY / RUNTIME_SECRETS_MASTER_KEY) must be set via environment",
  );
}
