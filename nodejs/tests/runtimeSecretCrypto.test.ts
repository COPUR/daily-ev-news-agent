import { describe, expect, it } from "vitest";
import {
  decryptRuntimeSecret,
  encryptRuntimeSecret,
  runtimeSecretMasterKey,
} from "../src/infrastructure/security/runtimeSecretCrypto.js";

describe("runtime secret crypto", () => {
  it("encrypts OAuth token bundles with authenticated encryption", () => {
    const key = runtimeSecretMasterKey("test-master-key");
    const plain = JSON.stringify({ accessToken: "access", refreshToken: "refresh" });

    const first = encryptRuntimeSecret(plain, key);
    const second = encryptRuntimeSecret(plain, key);

    expect(first).not.toContain("access");
    expect(first).not.toBe(second);
    expect(decryptRuntimeSecret(first, key)).toBe(plain);
  });

  it("rejects tampered ciphertext", () => {
    const key = runtimeSecretMasterKey("test-master-key");
    const envelope = encryptRuntimeSecret("secret", key);
    const tampered = `${envelope.slice(0, -1)}${envelope.endsWith("A") ? "B" : "A"}`;

    expect(() => decryptRuntimeSecret(tampered, key)).toThrow();
  });
});
